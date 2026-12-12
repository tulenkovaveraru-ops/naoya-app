import { decompressFrame, parseGIF } from "npm:gifuct-js@2.1.2";
import jpeg from "npm:jpeg-js@0.4.4";
import { Buffer } from "node:buffer";

export function sampleGif(bytes: Uint8Array): string[] {
  const gif = parseGIF(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const { width, height } = gif.lsd;
  if (!width || !height || width > 640 || height > 640) return [];
  const frames = gif.frames.filter(frame => "image" in frame);
  if (frames.length < 2) return [];
  const last = Math.min(Math.round((frames.length - 1) * 0.6), 42);
  const pixels = new Uint8Array(width * height * 4).fill(255);
  const previews: string[] = [];
  let previous: ReturnType<typeof decompressFrame> | undefined;
  let beforePrevious: Uint8Array | undefined;

  for (let index = 0; index <= last; index++) {
    if (previous?.disposalType === 2) {
      const { left, top, width: patchWidth, height: patchHeight } = previous.dims;
      for (let y = top; y < top + patchHeight; y++) pixels.fill(255, (y * width + left) * 4, (y * width + left + patchWidth) * 4);
    } else if (beforePrevious) {
      pixels.set(beforePrevious);
    }

    const descriptor = frames[index].image.descriptor;
    if (descriptor.left + descriptor.width > width || descriptor.top + descriptor.height > height) return [];
    const frame = decompressFrame(frames[index], gif.gct, true);
    beforePrevious = frame.disposalType === 3 ? pixels.slice() : undefined;
    const { left, top, width: patchWidth, height: patchHeight } = frame.dims;
    for (let y = 0; y < patchHeight; y++) {
      for (let x = 0; x < patchWidth; x++) {
        const source = (y * patchWidth + x) * 4;
        if (!frame.patch[source + 3]) continue;
        const dest = ((top + y) * width + left + x) * 4;
        pixels[dest] = frame.patch[source];
        pixels[dest + 1] = frame.patch[source + 1];
        pixels[dest + 2] = frame.patch[source + 2];
      }
    }
    if (index === 0 || index === last) {
      previews.push("data:image/jpeg;base64," + Buffer.from(jpeg.encode({ data: pixels, width, height }, 75).data).toString("base64"));
    }
    previous = frame;
  }
  return previews;
}
