import type { Point } from '../graph/positions';

export interface Area { left: number; right: number; top: number; bottom: number }

/** Leave at least 40% of the canvas, or 200px, between search and inspector. */
export function narrowInspectorCap(height: number, searchBottom: number): number {
	return Math.max(0, height - 8 - searchBottom - Math.max(200, height * 0.4));
}

/** Smallest pan that contains the target, with the anchor taking priority if it cannot fit. */
export function panIntoOpenArea(area: Area, target: Area, anchor: Area, padding = 16): Point | null {
	const shift = (min: number, max: number, start: number, end: number, a: number, b: number): number => {
		const low = min + padding, high = max - padding;
		if (end - start > high - low) {
			// A large neighbourhood cannot fit without zooming. Keep its centre as
			// close as possible while leaving the selected node fully visible.
			const centered = (low + high - start - end) / 2;
			return b - a > high - low ? (low + high - a - b) / 2 : Math.max(low - a, Math.min(high - b, centered));
		}
		return start < low ? low - start : end > high ? high - end : 0;
	};
	const x = shift(area.left, area.right, target.left, target.right, anchor.left, anchor.right);
	const y = shift(area.top, area.bottom, target.top, target.bottom, anchor.top, anchor.bottom);
	return Math.abs(x) < 0.5 && Math.abs(y) < 0.5 ? null : { x, y };
}
