// Capturing the views as raw pixels: the one piece of MRCOM that needs the DOM.
//
// logic/mrcom/ must stay DOM-free so SlicerAlbula's Deno server can import it, so the writer takes
// RAW pixels (logic/mrcom/sc-pixels.ts CapturedFrame) and this is where they come from. Nothing in
// logic/ imports this file.
//
// WebGPU readback caveat, from docs/MRCOM-PLAN.md section 10.6: `drawImage(webgpuCanvas)` is only
// reliable in the same task as the present, because a configured context may drop its swap-chain
// image afterwards. So `render` is called immediately before the composite and the whole composite
// happens synchronously in one task. When a canvas still comes back blank, that canvas is reported
// as empty rather than silently contributing black - and a write never fails because capture did:
// the bundle writer substitutes a placeholder (sc-pixels.ts).

/** Raw RGBA, as the MRCOM writer wants it. */
export interface CapturedFrame {
  rgba: Uint8Array;
  width: number;
  height: number;
}

export interface CaptureOptions {
  /**
   * Re-render every view, synchronously, just before the composite. For WebGPU canvases this is
   * what makes the grab reliable rather than intermittently blank.
   */
  render?: () => void;
  /** Longest edge of the result. Default 1280, which is also the writer's default cap. */
  maxEdge?: number;
  /** Behind the canvases, for the gaps between cells. Default Slicer's view-gap blue-grey. */
  background?: string;
  /** Only capture canvases matching this selector. Default every canvas under the root. */
  selector?: string;
}

export interface CaptureReport extends CapturedFrame {
  /** How many canvases contributed. */
  canvases: number;
  /** Canvases that were present but came back empty, by their id or index. */
  blank: string[];
  /** The scale the composite was taken at, 1 when nothing was downscaled. */
  scale: number;
}

const DEFAULT_MAX_EDGE = 1280;

/** Is anything at all drawn here? A fully transparent grab means the readback failed. */
function hasInk(data: Uint8ClampedArray): boolean {
  // Sample rather than scan: a blank canvas is blank everywhere, and a 4K composite is 33M bytes.
  const step = Math.max(4, (Math.floor(data.length / 4 / 4096) * 4) || 4);
  for (let i = 3; i < data.length; i += step) if (data[i] !== 0) return true;
  return false;
}

/**
 * Composite the view canvases under `root` into one RGBA frame.
 *
 * @param root the element the views are mounted in (AppShell.main, or the demo's grid)
 * @param options see CaptureOptions
 * @returns the pixels, plus what contributed and what came back blank
 */
export function captureViews(root: HTMLElement, options: CaptureOptions = {}): CaptureReport {
  const maxEdge = options.maxEdge ?? DEFAULT_MAX_EDGE;
  const bounds = root.getBoundingClientRect();
  const canvases = [...root.querySelectorAll<HTMLCanvasElement>(options.selector ?? "canvas")]
    .filter((c) => c.width > 0 && c.height > 0 && c.offsetParent !== null);

  const width = Math.max(1, Math.round(bounds.width));
  const height = Math.max(1, Math.round(bounds.height));
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const outWidth = Math.max(1, Math.round(width * scale));
  const outHeight = Math.max(1, Math.round(height * scale));

  const out = document.createElement("canvas");
  out.width = outWidth;
  out.height = outHeight;
  const ctx = out.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    return { rgba: new Uint8Array(outWidth * outHeight * 4), width: outWidth, height: outHeight, canvases: 0, blank: [], scale };
  }
  ctx.fillStyle = options.background ?? "#1b2740";
  ctx.fillRect(0, 0, outWidth, outHeight);

  // Same task as the present: render, then composite, with nothing awaited in between.
  options.render?.();

  const blank: string[] = [];
  let drawn = 0;
  for (const [index, canvas] of canvases.entries()) {
    const box = canvas.getBoundingClientRect();
    const x = (box.left - bounds.left) * scale;
    const y = (box.top - bounds.top) * scale;
    const w = box.width * scale;
    const h = box.height * scale;
    if (w < 1 || h < 1) continue;
    try {
      ctx.drawImage(canvas, x, y, w, h);
      drawn++;
    } catch {
      // A tainted or unreadable canvas: name it rather than contribute a black rectangle.
      blank.push(canvas.id || `canvas[${index}]`);
    }
  }

  const image = ctx.getImageData(0, 0, outWidth, outHeight);
  if (drawn > 0 && !hasInk(image.data)) {
    // Every canvas drew without throwing and the result is still empty: the classic WebGPU
    // swap-chain-already-gone case. Say so, so the caller can retry inside a frame callback.
    blank.push("(composite came back empty - capture outside a rendered frame?)");
  }

  return {
    rgba: new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength),
    width: outWidth,
    height: outHeight,
    canvases: drawn,
    blank,
    scale,
  };
}

/**
 * Capture inside an animation frame, which is where a WebGPU grab is reliable.
 *
 * @param root the element the views are mounted in
 * @param options see CaptureOptions
 * @returns the pixels
 */
export function captureViewsInFrame(
  root: HTMLElement,
  options: CaptureOptions = {},
): Promise<CaptureReport> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve(captureViews(root, options)));
  });
}
