export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FlipTransform {
  dx: number;
  dy: number;
  sw: number;
  sh: number;
}

export const LIGHTBOX_OPEN_MS = 260;
export const LIGHTBOX_CLOSE_MS = 210;
const LIGHTBOX_OPEN_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const LIGHTBOX_CLOSE_EASING = "cubic-bezier(0.32, 0, 0.2, 1)";
const IDENTITY_TRANSFORM = "translate3d(0px, 0px, 0) scale(1, 1)";

export function computeFlipTransform(from: RectLike, to: RectLike): FlipTransform | null {
  if (
    !Number.isFinite(from.left) ||
    !Number.isFinite(from.top) ||
    !Number.isFinite(from.width) ||
    !Number.isFinite(from.height) ||
    !Number.isFinite(to.left) ||
    !Number.isFinite(to.top) ||
    !Number.isFinite(to.width) ||
    !Number.isFinite(to.height) ||
    from.width <= 0 ||
    from.height <= 0 ||
    to.width <= 0 ||
    to.height <= 0
  ) {
    return null;
  }

  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const sw = from.width / to.width;
  const sh = from.height / to.height;

  if (
    Math.abs(dx) <= 2 &&
    Math.abs(dy) <= 2 &&
    Math.abs(sw - 1) <= 0.01 &&
    Math.abs(sh - 1) <= 0.01
  ) {
    return null;
  }

  return { dx, dy, sw, sh };
}

export function formatFlipTransform(flip: FlipTransform): string {
  return `translate3d(${flip.dx}px, ${flip.dy}px, 0) scale(${flip.sw}, ${flip.sh})`;
}

export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

/**
 * The opacity an interrupted fade had reached, so a reversed transition
 * continues from it instead of jumping to fully hidden or fully shown. Null
 * when the animation did not animate opacity.
 */
function animatedOpacity(element: HTMLElement, animation: Animation | null): number | null {
  const effect = animation?.effect;
  if (!effect || !("getKeyframes" in effect)) return null;
  if (!(effect as KeyframeEffect).getKeyframes().some((frame) => frame.opacity != null)) {
    return null;
  }
  if (typeof getComputedStyle !== "function") return null;
  const opacity = Number.parseFloat(getComputedStyle(element).opacity);
  return Number.isFinite(opacity) ? opacity : null;
}

export interface RunLightboxFlipOptions {
  element: HTMLElement;
  direction: "open" | "close";
  sidebarRect: RectLike | null;
  previousAnimation: Animation | null;
  skipSpatial?: boolean;
  onFinish?: () => void;
}

/**
 * Runs a one-shot Web Animations API FLIP transition between the sidebar
 * thumbnail rect and the full Quick Look media box.
 *
 * Uses WAAPI rather than CSS class transitions + `requestAnimationFrame` so
 * fast WebKit commits cannot coalesce the initial inverted transform with the
 * target frame, and so rapid Space toggles interrupt and reverse cleanly from
 * the element's mid-flight position.
 */
export function runLightboxFlip(options: RunLightboxFlipOptions): Animation | null {
  const {
    element,
    direction,
    sidebarRect,
    previousAnimation,
    skipSpatial = false,
    onFinish,
  } = options;

  const midFlightRect = previousAnimation ? element.getBoundingClientRect() : null;
  const midFlightOpacity = animatedOpacity(element, previousAnimation);
  previousAnimation?.cancel();

  if (typeof element.animate !== "function") {
    return null;
  }

  const duration = direction === "open" ? LIGHTBOX_OPEN_MS : LIGHTBOX_CLOSE_MS;
  const easing = direction === "open" ? LIGHTBOX_OPEN_EASING : LIGHTBOX_CLOSE_EASING;
  const fill: FillMode = direction === "close" ? "forwards" : "none";

  const reducedMotion = prefersReducedMotion();
  const baseRect =
    !skipSpatial && !reducedMotion && sidebarRect ? element.getBoundingClientRect() : null;
  const sidebarFlip = baseRect && sidebarRect ? computeFlipTransform(sidebarRect, baseRect) : null;

  let keyframes: Keyframe[];
  if (sidebarFlip && baseRect) {
    const hasMidFlight =
      midFlightRect !== null &&
      Number.isFinite(midFlightRect.left) &&
      Number.isFinite(midFlightRect.top) &&
      Number.isFinite(midFlightRect.width) &&
      Number.isFinite(midFlightRect.height) &&
      midFlightRect.width > 0 &&
      midFlightRect.height > 0;
    const currentFlip = hasMidFlight ? computeFlipTransform(midFlightRect, baseRect) : null;
    const startTransform =
      direction === "open"
        ? hasMidFlight
          ? currentFlip
            ? formatFlipTransform(currentFlip)
            : IDENTITY_TRANSFORM
          : formatFlipTransform(sidebarFlip)
        : currentFlip
          ? formatFlipTransform(currentFlip)
          : IDENTITY_TRANSFORM;
    const endTransform =
      direction === "open" ? IDENTITY_TRANSFORM : formatFlipTransform(sidebarFlip);
    element.style.transformOrigin = "top left";
    keyframes =
      midFlightOpacity !== null
        ? [
            { transform: startTransform, opacity: midFlightOpacity },
            { transform: endTransform, opacity: 1 },
          ]
        : [{ transform: startTransform }, { transform: endTransform }];
  } else {
    element.style.transformOrigin = "center center";
    keyframes =
      direction === "open"
        ? [
            {
              opacity: midFlightOpacity ?? 0,
              transform: reducedMotion ? "none" : "scale(0.95)",
            },
            { opacity: 1, transform: "none" },
          ]
        : [
            { opacity: midFlightOpacity ?? 1, transform: "none" },
            { opacity: 0, transform: reducedMotion ? "none" : "scale(0.95)" },
          ];
  }

  const animation = element.animate(keyframes, { duration, easing, fill });
  if (onFinish) {
    animation.addEventListener("finish", onFinish, { once: true });
  }
  return animation;
}
