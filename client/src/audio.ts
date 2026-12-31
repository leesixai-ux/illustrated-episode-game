// 播對白聲（Fish Audio 設定聲線合成嘅 WAV blob）。
//
// iPhone 播放修法（實測驗證），唔好重蹈
// 「合成成功但真機冇聲」：
// - 撳 Play 嗰下手勢入面 unlockAudio()：整 AudioContext、
//   resume、播一格靜音 buffer 逼開音訊路，順手解鎖 <audio>。
// - claimPlaybackSession()：宣告 playback audio session，
//   iPhone 靜音掣唔會靜咗 WebAudio（iOS 16.4+）。
// - WebAudio 主路；context 俾系統 suspended／打斷就跌去
//   <audio> 後備路播同一段聲，唔好靜靜雞當播完。
// - Fish WAV 自己拆 PCM（iPhone decodeAudioData 對 Fish 嘅
//   WAV 會直接拒絕，唔係檔案壞）。

let context: AudioContext | null = null;
let current: AudioBufferSourceNode | null = null;
let currentElement: HTMLAudioElement | null = null;
let currentElementUrl: string | null = null;
let currentElementFinish: (() => void) | null = null;

function claimPlaybackSession(): void {
  try {
    const session = (navigator as { audioSession?: { type: string } }).audioSession;
    if (session) session.type = "playback";
  } catch {
    // 舊瀏覽器冇呢個 API
  }
}

function graph(): AudioContext {
  if (!context) {
    claimPlaybackSession();
    context = new AudioContext();
  }
  return context;
}

/** 喺撳 Play 嗰陣叫（手勢入面），之後合成好先自動播都出到聲。 */
export async function unlockAudio(): Promise<boolean> {
  claimPlaybackSession();
  try {
    const primer = new Audio(
      "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=",
    );
    primer.volume = 0;
    void primer.play().catch(() => undefined);
  } catch {
    // 解鎖唔到都照行 WebAudio 路
  }
  const ctx = graph();
  if (ctx.state !== "running") {
    try {
      await ctx.resume();
    } catch {
      // 未撳之前一直 suspended；iOS 被打斷都要撳先返嚟
    }
    if ((ctx.state as string) === "running") {
      try {
        const source = ctx.createBufferSource();
        source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
        source.connect(ctx.destination);
        source.start();
      } catch {
        // 開唔到都照行，playBuffer 有後備路
      }
    }
  }
  return ctx.state === "running";
}

/** 自己拆 WAVE PCM（16-bit／8-bit／float32，單或雙聲道）做 AudioBuffer。 */
function parseWavPcm(ctx: AudioContext, bytes: Uint8Array): AudioBuffer | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(
      bytes[offset] ?? 0,
      bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0,
      bytes[offset + 3] ?? 0,
    );
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataLength = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunk = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (chunk === "fmt " && size >= 16 && body + 16 <= bytes.length) {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      if (format === 0xfffe && size >= 40 && body + 26 <= bytes.length) {
        format = view.getUint16(body + 24, true);
      }
    } else if (chunk === "data") {
      dataOffset = body;
      dataLength = Math.min(size, bytes.length - body);
      break;
    }
    if (size > bytes.length) break;
    offset = body + size + (size % 2);
  }
  if (dataOffset < 0 || channels < 1 || channels > 2 || sampleRate < 8000) return null;
  const bytesPerSample = bits / 8;
  if (![1, 2, 4].includes(bytesPerSample)) return null;
  const frames = Math.floor(dataLength / (bytesPerSample * channels));
  if (frames < 1) return null;
  const buffer = ctx.createBuffer(channels, frames, sampleRate);
  for (let channel = 0; channel < channels; channel++) {
    const out = buffer.getChannelData(channel);
    for (let frame = 0; frame < frames; frame++) {
      const at = dataOffset + (frame * channels + channel) * bytesPerSample;
      if (format === 3 && bits === 32) out[frame] = view.getFloat32(at, true);
      else if (bits === 16) out[frame] = view.getInt16(at, true) / 32768;
      else if (bits === 8) out[frame] = ((bytes[at] ?? 128) - 128) / 128;
      else if (bits === 32) out[frame] = view.getInt32(at, true) / 2147483648;
      else return null;
    }
  }
  return buffer;
}

async function decodeAudio(bytes: Uint8Array): Promise<AudioBuffer> {
  const ctx = graph();
  const pcm = parseWavPcm(ctx, bytes);
  if (pcm) return pcm;
  return ctx.decodeAudioData(
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
}

/** 將 buffer 寫返做 16-bit WAV blob，俾 <audio> 後備路播。 */
function wavBlobUrl(buffer: AudioBuffer): string {
  const frames = buffer.length;
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, frames * 2, true);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) =>
    buffer.getChannelData(i),
  );
  for (let frame = 0; frame < frames; frame++) {
    let sample = 0;
    for (const channel of channels) sample += channel[frame] ?? 0;
    sample /= Math.max(1, channels.length);
    view.setInt16(44 + frame * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  }
  return URL.createObjectURL(
    new Blob([bytes.buffer as ArrayBuffer], { type: "audio/wav" }),
  );
}

function playElement(buffer: AudioBuffer): Promise<void> {
  claimPlaybackSession();
  return new Promise((resolve) => {
    const url = wavBlobUrl(buffer);
    const element = new Audio(url);
    currentElement = element;
    currentElementUrl = url;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      if (currentElement === element) {
        currentElement = null;
        currentElementUrl = null;
        currentElementFinish = null;
      }
      URL.revokeObjectURL(url);
      resolve();
    };
    currentElementFinish = finish;
    const guard = setTimeout(finish, buffer.duration * 1000 + 2500);
    element.onended = finish;
    element.onerror = finish;
    element.play().catch(finish);
  });
}

async function playBuffer(buffer: AudioBuffer): Promise<void> {
  const ctx = graph();
  stopAudio();
  if (ctx.state !== "running") {
    await Promise.race([
      ctx.resume().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 800)),
    ]);
  }
  if (ctx.state !== "running") return playElement(buffer);
  return new Promise((resolve) => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const guard = setTimeout(
      () => {
        if (current === source) current = null;
        try {
          source.stop();
        } catch {
          // 已經播完
        }
        resolve();
      },
      buffer.duration * 1000 + 2500,
    );
    source.onended = () => {
      clearTimeout(guard);
      if (current === source) current = null;
      resolve();
    };
    current = source;
    source.start();
  });
}

export function stopAudio(): void {
  if (current) {
    const source = current;
    current = null;
    try {
      source.stop();
    } catch {
      // 已經播完
    }
  }
  if (currentElement) {
    const element = currentElement;
    const url = currentElementUrl;
    currentElement = null;
    currentElementUrl = null;
    element.pause();
    element.removeAttribute("src");
    if (url) URL.revokeObjectURL(url);
    currentElementFinish?.();
    currentElementFinish = null;
  }
}

/**
 * 由 blob URL 攞聲檔播到完（或者 stopAudio() 為止）。
 * 解碼好嘅 buffer 按 URL cache，重播唔使再 fetch。
 */
const bufferCache = new Map<string, AudioBuffer>();

export async function playAudioUrl(url: string): Promise<void> {
  let buffer = bufferCache.get(url);
  if (!buffer) {
    const response = await fetch(url);
    if (!response.ok) throw new Error("攞唔到對白聲檔");
    buffer = await decodeAudio(new Uint8Array(await response.arrayBuffer()));
    bufferCache.set(url, buffer);
  }
  await playBuffer(buffer);
}
