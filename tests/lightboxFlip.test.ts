import { describe, expect, test } from "bun:test";
import {
  computeFlipTransform,
  formatFlipTransform,
  LIGHTBOX_CLOSE_MS,
  LIGHTBOX_OPEN_MS,
  type RectLike,
  runLightboxFlip,
  sidebarMediaRect,
} from "../src/lib/lightboxFlip";

interface FakeAnimation extends Partial<Animation> {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancelled: boolean;
  finish: () => void;
}

function createFakeElement(getRect: () => RectLike) {
  const animations: FakeAnimation[] = [];
  const style: Record<string, string> = {};
  const element = {
    style,
    getBoundingClientRect: () => getRect(),
    animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      const listeners = new Set<() => void>();
      const anim: FakeAnimation = {
        keyframes,
        options,
        cancelled: false,
        effect: { getKeyframes: () => keyframes } as unknown as KeyframeEffect,
        cancel() {
          anim.cancelled = true;
          listeners.clear();
        },
        addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
          if (type === "finish" && typeof cb === "function") {
            listeners.add(cb as () => void);
          }
        },
        finish() {
          for (const cb of [...listeners]) {
            listeners.delete(cb);
            cb();
          }
        },
      };
      animations.push(anim);
      return anim as unknown as Animation;
    },
  };
  return { element: element as unknown as HTMLElement, style, animations };
}

describe("lightboxFlip", () => {
  test("fits screenshots inside the sidebar without stretching the player frame", () => {
    const frame = createFakeElement(() => ({ left: 10, top: 30, width: 320, height: 180 })).element;
    const image = {
      naturalWidth: 640,
      naturalHeight: 480,
      getBoundingClientRect: frame.getBoundingClientRect,
    } as HTMLImageElement;
    expect(sidebarMediaRect(frame, image)).toEqual({ left: 50, top: 30, width: 240, height: 180 });
    expect(sidebarMediaRect(frame, null)).toEqual(frame.getBoundingClientRect());
  });

  test("computes spatial FLIP delta from sidebar thumbnail rect to full lightbox rect", () => {
    const sidebar: RectLike = { left: 16, top: 80, width: 280, height: 157.5 };
    const lightbox: RectLike = { left: 220, top: 100, width: 1000, height: 562.5 };

    const flip = computeFlipTransform(sidebar, lightbox);
    expect(flip).toEqual({
      dx: -204,
      dy: -20,
      sw: 0.28,
      sh: 0.28,
    });
    expect(formatFlipTransform(flip!)).toBe("translate3d(-204px, -20px, 0) scale(0.28, 0.28)");
  });

  test("returns null for degenerate or negligible geometry", () => {
    const rect: RectLike = { left: 100, top: 100, width: 400, height: 225 };
    expect(computeFlipTransform({ left: 0, top: 0, width: 0, height: 0 }, rect)).toBeNull();
    expect(computeFlipTransform(rect, { left: 101, top: 99, width: 401, height: 225 })).toBeNull();
  });

  test("animates open from sidebar rect to full lightbox and close back to sidebar rect", () => {
    const sidebarRect: RectLike = { left: 16, top: 80, width: 280, height: 157.5 };
    const lightboxRect: RectLike = { left: 220, top: 100, width: 1000, height: 562.5 };
    const { element, style, animations } = createFakeElement(() => lightboxRect);

    const openAnim = runLightboxFlip({
      element,
      direction: "open",
      sidebarRect,
      previousAnimation: null,
    });
    expect(openAnim).not.toBeNull();
    expect(style.transformOrigin).toBe("top left");
    expect(animations[0].keyframes).toEqual([
      { transform: "translate3d(-204px, -20px, 0) scale(0.28, 0.28)" },
      { transform: "translate3d(0px, 0px, 0) scale(1, 1)" },
    ]);
    expect(animations[0].options.duration).toBe(LIGHTBOX_OPEN_MS);
    expect(animations[0].options.fill).toBe("none");

    let closed = false;
    const closeAnim = runLightboxFlip({
      element,
      direction: "close",
      sidebarRect,
      previousAnimation: null,
      onFinish: () => {
        closed = true;
      },
    });
    expect(closeAnim).not.toBeNull();
    expect(animations[1].keyframes).toEqual([
      { transform: "translate3d(0px, 0px, 0) scale(1, 1)" },
      { transform: "translate3d(-204px, -20px, 0) scale(0.28, 0.28)" },
    ]);
    expect(animations[1].options.duration).toBe(LIGHTBOX_CLOSE_MS);
    expect(animations[1].options.fill).toBe("forwards");

    animations[1].finish();
    expect(closed).toBe(true);
  });

  test("reversing mid-flight captures current visual position before canceling previous animation", () => {
    const sidebarRect: RectLike = { left: 16, top: 80, width: 280, height: 157.5 };
    const midFlightRect: RectLike = { left: 120, top: 90, width: 640, height: 360 };
    const lightboxRect: RectLike = { left: 220, top: 100, width: 1000, height: 562.5 };

    let active = false;
    const { element, animations } = createFakeElement(() =>
      active ? midFlightRect : lightboxRect,
    );

    const openAnim = runLightboxFlip({
      element,
      direction: "open",
      sidebarRect,
      previousAnimation: null,
    });
    active = true;
    // Cancel hook simulates browser restoring base layout rect once WAAPI is cancelled.
    const origCancel = openAnim!.cancel.bind(openAnim);
    openAnim!.cancel = () => {
      active = false;
      origCancel();
    };

    runLightboxFlip({
      element,
      direction: "close",
      sidebarRect,
      previousAnimation: openAnim,
    });

    expect(animations[0].cancelled).toBe(true);
    expect(animations[1].keyframes).toEqual([
      { transform: "translate3d(-100px, -10px, 0) scale(0.64, 0.64)" },
      { transform: "translate3d(-204px, -20px, 0) scale(0.28, 0.28)" },
    ]);
  });

  test("reopening right after close starts preserves identity instead of jumping back to sidebar", () => {
    const sidebarRect: RectLike = { left: 16, top: 80, width: 280, height: 157.5 };
    const lightboxRect: RectLike = { left: 220, top: 100, width: 1000, height: 562.5 };
    // Simulate a close animation that has barely moved (< 2px / < 1% scale).
    const barelyMovedRect: RectLike = { left: 219, top: 100, width: 999, height: 562 };
    let closing = false;
    const { element, animations } = createFakeElement(() =>
      closing ? barelyMovedRect : lightboxRect,
    );

    const closeAnim = runLightboxFlip({
      element,
      direction: "close",
      sidebarRect,
      previousAnimation: null,
    });
    closing = true;
    const origCancel = closeAnim!.cancel.bind(closeAnim);
    closeAnim!.cancel = () => {
      closing = false;
      origCancel();
    };

    runLightboxFlip({
      element,
      direction: "open",
      sidebarRect,
      previousAnimation: closeAnim,
    });

    expect(animations[0].cancelled).toBe(true);
    expect(animations[1].keyframes).toEqual([
      { transform: "translate3d(0px, 0px, 0) scale(1, 1)" },
      { transform: "translate3d(0px, 0px, 0) scale(1, 1)" },
    ]);
  });

  test("falls back to non-spatial fade when skipSpatial is set or sidebar rect is missing", () => {
    const lightboxRect: RectLike = { left: 220, top: 100, width: 1000, height: 562.5 };
    const { element, style, animations } = createFakeElement(() => lightboxRect);

    runLightboxFlip({
      element,
      direction: "close",
      sidebarRect: { left: 16, top: 80, width: 280, height: 157.5 },
      previousAnimation: null,
      skipSpatial: true,
    });
    expect(style.transformOrigin).toBe("center center");
    expect(animations[0].keyframes).toEqual([
      { opacity: 1, transform: "none" },
      { opacity: 0, transform: "scale(0.95)" },
    ]);
  });

  test("reverses a fallback fade from its current opacity and scale in both directions", () => {
    const lightboxRect: RectLike = { left: 220, top: 100, width: 1000, height: 562.5 };
    const { element, animations } = createFakeElement(() => lightboxRect);
    const originalGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (() => ({
      opacity: "0.4",
      transform: "matrix(0.97, 0, 0, 0.97, 0, 0)",
    })) as unknown as typeof getComputedStyle;
    try {
      const closing = runLightboxFlip({
        element,
        direction: "close",
        sidebarRect: null,
        previousAnimation: null,
      });
      expect(animations[0].keyframes[0]).toEqual({ opacity: 1, transform: "none" });

      const reopening = runLightboxFlip({
        element,
        direction: "open",
        sidebarRect: null,
        previousAnimation: closing,
      });
      expect(animations[0].cancelled).toBe(true);
      const currentFrame = { opacity: 0.4, transform: "matrix(0.97, 0, 0, 0.97, 0, 0)" };
      expect(animations[1].keyframes[0]).toEqual(currentFrame);
      runLightboxFlip({
        element,
        direction: "close",
        sidebarRect: null,
        previousAnimation: reopening,
      });
      expect(animations[2].keyframes[0]).toEqual(currentFrame);
    } finally {
      globalThis.getComputedStyle = originalGetComputedStyle;
    }
  });

  test("theater close preserves the transform and origin of an interrupted spatial open", () => {
    const { element, style, animations } = createFakeElement(() => ({
      left: 220,
      top: 100,
      width: 1000,
      height: 562.5,
    }));
    const opening = runLightboxFlip({
      element,
      direction: "open",
      sidebarRect: { left: 16, top: 80, width: 280, height: 157.5 },
      previousAnimation: null,
    });
    expect(animations[0].keyframes.every((frame) => frame.opacity === undefined)).toBe(true);
    const originalGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (() => ({
      opacity: "1",
      transform: animations[0].cancelled ? "none" : "matrix(0.64, 0, 0, 0.64, -100, -10)",
      transformOrigin: "0px 0px",
    })) as unknown as typeof getComputedStyle;
    try {
      runLightboxFlip({
        element,
        direction: "close",
        sidebarRect: null,
        previousAnimation: opening,
        skipSpatial: true,
      });
      expect(animations[0].cancelled).toBe(true);
      expect(style.transformOrigin).toBe("0px 0px");
      expect(animations[1].keyframes[0]).toEqual({
        opacity: 1,
        transform: "matrix(0.64, 0, 0, 0.64, -100, -10)",
      });
    } finally {
      globalThis.getComputedStyle = originalGetComputedStyle;
    }
  });

  test("preserves an interrupted theater fade's opacity when reopening spatially", () => {
    const sidebarRect: RectLike = { left: 16, top: 80, width: 280, height: 157.5 };
    const lightboxRect: RectLike = { left: 220, top: 100, width: 1000, height: 562.5 };
    const midFlightRect: RectLike = { left: 230, top: 106, width: 980, height: 551.25 };
    let fading = false;
    const { element, animations } = createFakeElement(() =>
      fading ? midFlightRect : lightboxRect,
    );
    const originalGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (() => ({
      opacity: fading ? "0.4" : "1",
    })) as unknown as typeof getComputedStyle;
    try {
      const closing = runLightboxFlip({
        element,
        direction: "close",
        sidebarRect,
        previousAnimation: null,
        skipSpatial: true,
      });
      fading = true;
      const origCancel = closing!.cancel.bind(closing);
      closing!.cancel = () => {
        fading = false;
        origCancel();
      };

      const reopening = runLightboxFlip({
        element,
        direction: "open",
        sidebarRect,
        previousAnimation: closing,
      });

      expect(animations[0].cancelled).toBe(true);
      expect(animations[1].keyframes).toEqual([
        { opacity: 0.4, transform: "translate3d(10px, 6px, 0) scale(0.98, 0.98)" },
        { opacity: 1, transform: "translate3d(0px, 0px, 0) scale(1, 1)" },
      ]);

      fading = true;
      const cancelReopening = reopening!.cancel.bind(reopening);
      reopening!.cancel = () => {
        fading = false;
        cancelReopening();
      };
      runLightboxFlip({
        element,
        direction: "close",
        sidebarRect,
        previousAnimation: reopening,
      });
      expect(animations[1].cancelled).toBe(true);
      expect(animations[2].keyframes).toEqual([
        { opacity: 0.4, transform: "translate3d(10px, 6px, 0) scale(0.98, 0.98)" },
        { opacity: 1, transform: "translate3d(-204px, -20px, 0) scale(0.28, 0.28)" },
      ]);
    } finally {
      globalThis.getComputedStyle = originalGetComputedStyle;
    }
  });
});
