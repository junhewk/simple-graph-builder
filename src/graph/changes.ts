import type { RelationshipCorrection } from '../types';

export interface GraphChange {
	merge?: { from: string; to: string };
	correction?: RelationshipCorrection;
}

/** One plugin-wide signal, plus the startup and modal barriers shared by views. */
export class GraphChanges {
	private listeners = new Set<(change: GraphChange) => void>();
	private idleListeners = new Set<() => void>();
	private holds = 0;
	private startupDone = false;
	private finishStartup!: () => void;
	readonly ready = new Promise<void>(resolve => { this.finishStartup = resolve; });

	completeStartup(): void { this.startupDone = true; this.finishStartup(); }
	get isReady(): boolean { return this.startupDone; }
	get blocked(): boolean { return this.holds > 0; }
	onChange(listener: (change: GraphChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	onIdle(listener: () => void): () => void {
		this.idleListeners.add(listener);
		return () => this.idleListeners.delete(listener);
	}
	emit(change: GraphChange = {}): void {
		for (const listener of this.listeners) listener(change);
	}
	/** Release is idempotent, including when a modal closes during async work. */
	hold(): () => void {
		this.holds++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--this.holds === 0) for (const listener of this.idleListeners) listener();
		};
	}
}

export interface RefreshClock {
	set(callback: () => void, delay: number): number;
	clear(timer: number): void;
}

/** Trailing debounce; a blocked burst stays pending until the interaction ends. */
export class GraphRefreshQueue {
	private timer: number | undefined;
	private pending = false;
	private running = false;
	private disposed = false;
	constructor(
		private readonly refresh: () => Promise<void>,
		private readonly blocked: () => boolean,
		private readonly onError: (error: unknown) => void,
		private readonly clock: RefreshClock = {
			set: (callback, delay) => window.setTimeout(callback, delay),
			clear: timer => window.clearTimeout(timer),
		},
	) {}
	request(delay = 500): void {
		if (this.disposed) return;
		this.pending = true;
		if (this.timer !== undefined) this.clock.clear(this.timer);
		this.timer = this.clock.set(() => { this.timer = undefined; this.resume(); }, delay);
	}
	resume(): void {
		if (this.disposed || !this.pending || this.timer !== undefined || this.running || this.blocked()) return;
		this.pending = false;
		this.running = true;
		// A modal can close and immediately enter canvas picking in one handler.
		// Check the barrier after that handoff, before touching the canvas.
		void Promise.resolve().then(() => {
			if (this.disposed) return;
			if (this.blocked() || this.timer !== undefined) { this.pending = true; return; }
			return this.refresh();
		}).catch(this.onError).finally(() => { this.running = false; this.resume(); });
	}
	dispose(): void {
		this.disposed = true;
		if (this.timer !== undefined) this.clock.clear(this.timer);
	}
}
