function boxAt(view, offset) {
  if (offset + 8 > view.byteLength) return null;
  let size = view.getUint32(offset);
  const type = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset + 4, 4));
  let header = 8;
  if (size === 1) {
    if (offset + 16 > view.byteLength) return null;
    size = Number(view.getBigUint64(offset + 8));
    header = 16;
  }
  if (!Number.isSafeInteger(size) || size < header) return null;
  return { type, size, body: offset + header, end: offset + size };
}

function* children(view, from, to) {
  for (let offset = from; offset < to;) {
    const box = boxAt(view, offset);
    if (!box || box.end > to) return;
    yield box;
    offset = box.end;
  }
}

export function readTrackType(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const movie = boxAt(view, 0);
  if (movie?.type !== "moov" || movie.end > view.byteLength) return "";
  let audio = false;
  let video = false;
  for (const track of children(view, movie.body, movie.end)) {
    if (track.type !== "trak") continue;
    for (const media of children(view, track.body, track.end)) {
      if (media.type !== "mdia") continue;
      for (const handler of children(view, media.body, media.end)) {
        if (handler.type !== "hdlr" || handler.body + 12 > handler.end) continue;
        const type = view.getUint32(handler.body + 8);
        audio ||= type === 0x736f756e; // soun
        video ||= type === 0x76696465; // vide
      }
    }
  }
  return video && audio ? "complete" : video ? "video" : audio ? "audio" : "";
}

async function readRange(url, start, length, signal, fullRequest = false) {
  const response = await fetch(url, {
    credentials: "omit", redirect: "error", cache: fullRequest ? "no-store" : "default",
    headers: fullRequest ? undefined : { Range: `bytes=${start}-${start + length - 1}` }, signal
  });
  if (!response.body) return { problem: "unavailable" };
  const reader = response.body.getReader();
  try {
    const mime = response.headers.get("content-type") || "";
    if (/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(mime)) return { problem: "html" };
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu.exec(response.headers.get("content-range") || "");
    if (response.status === 206 ? Number(range?.[1]) !== start : response.status !== 200 || start !== 0) {
      return { problem: "unavailable" };
    }
    if (fullRequest && range && Number(range[2]) + 1 !== Number(range[3])) return { problem: "unavailable" };
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await reader.read();
      if (result.done) break;
      const chunk = result.value.subarray(0, bytes.length - offset);
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (start === 0) {
      const prefix = new TextDecoder().decode(bytes.subarray(0, Math.min(offset, 256)));
      if (/^\s*<(?:!doctype\s+html|html\b|head\b|body\b|title\b)/iu.test(prefix)) return { problem: "html" };
    }
    return { bytes: bytes.subarray(0, offset), size: range ? Number(range[3]) : 0 };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function probeMp4(url, signal, download) {
  let offset = 0;
  const maxMovieSize = 2 * 1024 * 1024;
  for (let request = 0; request < 8; request++) {
    // Some CDNs answer Range and ordinary downloads differently. Check the
    // initial bytes without Range when deciding whether to start a download.
    const range = await readRange(url, offset, 8192, signal, download && request === 0);
    if (range.problem) return range.problem;
    const { bytes, size } = range;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let advanced = 0;
    for (let localOffset = 0; localOffset + 8 <= bytes.length;) {
      const box = boxAt(view, localOffset);
      if (!box) break;
      if (box.type === "moov") {
        if (box.end <= bytes.length) return readTrackType(bytes.subarray(localOffset, box.end)) || "unverified";
        if (box.size > maxMovieSize) return "unverified";
        const movie = await readRange(url, offset + localOffset, box.size, signal);
        return movie.problem || readTrackType(movie.bytes) || "unverified";
      }
      advanced = box.end;
      localOffset = advanced;
    }
    if (!advanced || size > 0 && offset + advanced >= size) break;
    offset += advanced;
  }
  return "unverified";
}

export async function inspectMp4Tracks(url, signal = AbortSignal.timeout(6000)) {
  const result = await probeMp4(url, signal, false);
  return ["complete", "video", "audio"].includes(result) ? result : "";
}

export function probeMp4Download(url, signal) {
  return probeMp4(url, signal, true);
}
