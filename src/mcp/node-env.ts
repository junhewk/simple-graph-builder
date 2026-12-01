/**
 * Node and Electron modules, on desktop only.
 *
 * Desktop Obsidian runs in Electron with Node integration, and `window.require`
 * is how a plugin reaches Node built-ins there. Agent access is the only part
 * of the plugin that does, and it is never reached on mobile, where the plugin
 * keeps working without it. Only the slices used are typed, so the modules can
 * be swapped for fakes in tests.
 */
import { Platform } from 'obsidian';
import type { HttpModule } from './server';

export interface FileStats {
	uid: number;
	mode: number;
	isDirectory(): boolean;
	isSymbolicLink(): boolean;
	isSocket(): boolean;
}

export interface FsModule {
	mkdirSync(path: string, options: { recursive: boolean; mode: number }): unknown;
	lstatSync(path: string): FileStats;
	chmodSync(path: string, mode: number): void;
	unlinkSync(path: string): void;
	writeFileSync(path: string, data: Uint8Array, options?: { mode: number; flag: string }): void;
	readFileSync(path: string, encoding: 'utf8'): string;
	renameSync(from: string, to: string): void;
}

export interface OsModule {
	homedir(): string;
	platform(): string;
	userInfo(): { uid: number };
}

export interface PathModule {
	join(...parts: string[]): string;
}

export interface NetSocket {
	once(event: 'connect', listener: () => void): unknown;
	once(event: 'error', listener: (err: Error & { code?: string }) => void): unknown;
	destroy(): void;
}

export interface NetModule {
	connect(path: string): NetSocket;
}

export interface ShellModule {
	/** Resolves to an error message, or '' on success. */
	openPath(path: string): Promise<string>;
	/** Rejects if no app handles the URL. */
	openExternal(url: string): Promise<void>;
	showItemInFolder(path: string): void;
}

export interface DesktopNode {
	http: HttpModule;
	fs: FsModule;
	os: OsModule;
	path: PathModule;
	net: NetModule;
	/** Absent if Electron's shell cannot be reached; the extension file can still be written. */
	shell: ShellModule | null;
}

let cached: DesktopNode | null | undefined;

export function loadDesktopNode(): DesktopNode | null {
	if (cached !== undefined) return cached;
	cached = null;
	if (!Platform.isDesktopApp) return null;
	const nodeRequire = (window as unknown as { require?: (id: string) => unknown }).require;
	if (typeof nodeRequire !== 'function') return null;
	try {
		let shell: ShellModule | null = null;
		try {
			shell = (nodeRequire('electron') as { shell?: ShellModule }).shell ?? null;
		} catch {
			shell = null;
		}
		cached = {
			http: nodeRequire('http') as HttpModule,
			fs: nodeRequire('fs') as FsModule,
			os: nodeRequire('os') as OsModule,
			path: nodeRequire('path') as PathModule,
			net: nodeRequire('net') as NetModule,
			shell,
		};
	} catch {
		cached = null;
	}
	return cached;
}
