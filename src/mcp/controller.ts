/**
 * Agent access: owns the MCP server's lifecycle, its token, the local socket
 * for Claude Desktop, and the files Claude Desktop runs. The settings tab
 * reads status and connection snippets from here.
 *
 * Two listeners share one dispatcher: TCP on 127.0.0.1 with a bearer token,
 * for Claude Code and Codex; and a local socket with no token, for Claude
 * Desktop's bridge (see local-socket.ts). Either can fail without the other.
 */
import { FileSystemAdapter } from 'obsidian';
import type SimpleGraphBuilderPlugin from '../main';
import { userExclusion } from '../analysis/exclusions';
import { isPdfFile, PDF_CONVERSION_LIMITS } from '../pdf/converter';
import { isVaultContentPath, normalizeVaultPath } from '../query/visibility';
import { BRIDGE_FILENAME, BRIDGE_SOURCE } from './bridge';
import { prepareChatGptPlugin } from './chatgpt-desktop';
import { claudeCodeCommand, claudeDesktopConfig, codexConfig, endpointUrl } from './client-config';
import { GraphWriter } from './graph-writer';
import { buildInstructions } from './instructions';
import { clearStaleSocket, localPaths, preparePrivateDir, removeSocket, type LocalPaths } from './local-socket';
import { buildMcpb, mcpbFileName } from './mcpb';
import { loadDesktopNode, type DesktopNode } from './node-env';
import { McpDispatcher } from './protocol';
import { McpHttpServer } from './server';
import { createToolRegistry } from './tools';

/** Per-device local storage, used before secret storage existed. */
const TOKEN_STORAGE_KEY = 'simple-graph-builder-mcp-token';
const TOKEN_SECRET_ID = 'simple-graph-builder-mcp-token';

export type McpStatus =
	| { state: 'off' }
	| { state: 'unsupported' }
	| { state: 'starting' }
	| { state: 'running'; port: number }
	| { state: 'error'; message: string };

export type LocalSocketStatus =
	| { state: 'off' }
	| { state: 'starting' }
	| { state: 'running'; path: string }
	| { state: 'error'; message: string };

/** Where the token is kept, for the settings page to say so. */
export type TokenStorage = 'secret' | 'local' | 'settings';

export interface ConnectionSnippets {
	url: string;
	claudeCode: string;
	codex: string;
	claudeDesktop: string | null;
}

export class McpController {
	private server: McpHttpServer | null = null;
	private socketServer: McpHttpServer | null = null;
	private current: McpStatus = { state: 'off' };
	private socketCurrent: LocalSocketStatus = { state: 'off' };
	/** The server reads the token per request; decrypting it each time is wasted work. */
	private cachedToken = '';

	constructor(private readonly plugin: SimpleGraphBuilderPlugin) {}

	get status(): McpStatus {
		return this.current;
	}

	/** The Claude Desktop connection. */
	get localSocket(): LocalSocketStatus {
		return this.socketCurrent;
	}

	get supported(): boolean {
		return loadDesktopNode() !== null;
	}

	async start(): Promise<void> {
		if (this.server?.running && this.socketServer?.running) return;
		const node = loadDesktopNode();
		if (!node) {
			this.current = { state: 'unsupported' };
			return;
		}

		const engine = this.plugin.queryEngine;
		const dispatcher = this.createDispatcher();
		this.token(); // make sure one exists before anything can connect

		if (!this.server?.running) {
			this.current = { state: 'starting' };
			const server = new McpHttpServer({ http: node.http, port: this.plugin.settings.mcpPort, token: () => this.token(), dispatcher });
			try {
				const port = await server.start();
				this.server = server;
				this.current = { state: 'running', port };
			} catch (e) {
				const code = (e as { code?: string }).code;
				this.current = {
					state: 'error',
					message: code === 'EADDRINUSE'
						? `Port ${this.plugin.settings.mcpPort} is in use (another vault or app?). Pick another port.`
						: `Could not start: ${e instanceof Error ? e.message : String(e)}`,
				};
			}
		}

		if (!this.socketServer?.running) await this.startLocalSocket(node, dispatcher);

		// Index up front so the first agent query is not the one that waits.
		void engine.ensureIndexed();
		await this.writeBridge();
	}

	async stop(): Promise<void> {
		const server = this.server;
		const socketServer = this.socketServer;
		this.server = null;
		this.socketServer = null;
		if (server) await server.stop();
		if (socketServer) {
			await socketServer.stop();
			const node = loadDesktopNode();
			const paths = node ? this.paths(node) : null;
			if (node && paths) removeSocket(node.fs, paths.socketPath);
		}
		this.current = { state: 'off' };
		this.socketCurrent = { state: 'off' };
	}

	async restart(): Promise<void> {
		await this.stop();
		if (this.plugin.settings.mcpEnabled) await this.start();
	}

	/**
	 * The bearer token for Claude Code and Codex, created on first use. Kept in
	 * secret storage when Obsidian has it; an older copy in local storage or
	 * data.json moves there, so existing agent configurations keep working.
	 */
	token(): string {
		const secrets = this.plugin.secrets;
		const app = this.plugin.app as AppWithLocalStorage;
		const hasLocal = typeof app.loadLocalStorage === 'function' && typeof app.saveLocalStorage === 'function';
		const local = (): string => {
			const stored = hasLocal ? app.loadLocalStorage?.(TOKEN_STORAGE_KEY) : null;
			return typeof stored === 'string' ? stored : '';
		};

		if (secrets.available) {
			if (this.cachedToken) return this.cachedToken;
			let token = secrets.get(TOKEN_SECRET_ID) ?? '';
			if (!token) {
				const candidate = local() || this.plugin.settings.mcpToken || generateToken();
				if (secrets.set(TOKEN_SECRET_ID, candidate)) token = candidate;
			}
			if (token) {
				// Secret storage holds the only copy from here on.
				if (local()) app.saveLocalStorage?.(TOKEN_STORAGE_KEY, null);
				if (this.plugin.settings.mcpToken) {
					this.plugin.settings.mcpToken = '';
					void this.plugin.saveSettings();
				}
				this.cachedToken = token;
				return token;
			}
		}

		if (hasLocal) {
			const stored = local();
			if (stored) return stored;
			const token = generateToken();
			app.saveLocalStorage?.(TOKEN_STORAGE_KEY, token);
			return token;
		}
		if (!this.plugin.settings.mcpToken) {
			this.plugin.settings.mcpToken = generateToken();
			void this.plugin.saveSettings();
		}
		return this.plugin.settings.mcpToken;
	}

	get tokenStorage(): TokenStorage {
		if (this.plugin.secrets.available) return 'secret';
		return typeof (this.plugin.app as AppWithLocalStorage).saveLocalStorage === 'function' ? 'local' : 'settings';
	}

	/** Invalidates Claude Code's and Codex's configuration. Takes effect on the next request. */
	async regenerateToken(): Promise<void> {
		const token = generateToken();
		const app = this.plugin.app as AppWithLocalStorage;
		this.cachedToken = '';
		if (this.plugin.secrets.set(TOKEN_SECRET_ID, token)) {
			this.cachedToken = token;
			return;
		}
		if (typeof app.saveLocalStorage === 'function') {
			app.saveLocalStorage(TOKEN_STORAGE_KEY, token);
		} else {
			this.plugin.settings.mcpToken = token;
			await this.plugin.saveSettings();
		}
	}

	snippets(): ConnectionSnippets {
		const port = this.current.state === 'running' ? this.current.port : this.plugin.settings.mcpPort;
		const token = this.token();
		const bridge = this.bridgePath();
		const node = loadDesktopNode();
		const paths = node ? this.paths(node) : null;
		return {
			url: endpointUrl(port),
			claudeCode: claudeCodeCommand(port, token),
			codex: codexConfig(port, token),
			claudeDesktop: bridge && paths ? claudeDesktopConfig(this.plugin.settings.mcpNodePath, bridge, paths.socketPath) : null,
		};
	}

	/**
	 * Write this vault's Claude Desktop extension and open it, which shows
	 * Claude Desktop's install dialog. Resolves to the file's path and, if the
	 * file could not be opened, why.
	 */
	async openClaudeDesktopExtension(): Promise<{ path: string; error: string }> {
		const { node, path } = this.writeClaudeDesktopExtension();
		if (!node.shell) return { path, error: 'Obsidian cannot open files with other apps on this device.' };
		return { path, error: await node.shell.openPath(path) };
	}

	/**
	 * Write this vault's ChatGPT Desktop plugin, list it in the personal
	 * catalog, and open its page in ChatGPT Desktop, where the user chooses
	 * Install. Resolves to why the page could not be opened, or ''.
	 */
	async openChatGptPlugin(): Promise<string> {
		const node = loadDesktopNode();
		const paths = node ? this.paths(node) : null;
		if (!node || !paths) throw new Error('ChatGPT Desktop needs a vault on this computer\'s disk.');
		preparePrivateDir(node.fs, node.os, paths.dir);
		const link = prepareChatGptPlugin(node, paths, {
			vaultName: this.plugin.app.vault.getName(),
			vaultId: paths.vaultId,
			version: this.plugin.manifest.version,
			author: this.plugin.manifest.author,
			socketPath: paths.socketPath,
			platform: paths.platform,
		});
		if (!node.shell) return 'Obsidian cannot open other apps on this device.';
		try {
			await node.shell.openExternal(link);
			return '';
		} catch (e) {
			return e instanceof Error ? e.message : String(e);
		}
	}

	/** Write the extension and show it in Finder or Explorer, to install by hand. */
	revealClaudeDesktopExtension(): string {
		const { node, path } = this.writeClaudeDesktopExtension();
		node.shell?.showItemInFolder(path);
		return path;
	}

	private writeClaudeDesktopExtension(): { node: DesktopNode; path: string } {
		const node = loadDesktopNode();
		const paths = node ? this.paths(node) : null;
		if (!node || !paths) throw new Error('Claude Desktop needs a vault on this computer\'s disk.');
		preparePrivateDir(node.fs, node.os, paths.dir);
		const vaultName = this.plugin.app.vault.getName();
		const bytes = buildMcpb({
			vaultName,
			vaultId: paths.vaultId,
			version: this.plugin.manifest.version,
			author: this.plugin.manifest.author,
			socketPath: paths.socketPath,
			platform: paths.platform,
		});
		const path = node.path.join(paths.dir, mcpbFileName(vaultName));
		node.fs.writeFileSync(path, bytes);
		return { node, path };
	}

	private async startLocalSocket(node: DesktopNode, dispatcher: McpDispatcher): Promise<void> {
		const paths = this.paths(node);
		if (!paths) {
			this.socketCurrent = { state: 'error', message: 'Unavailable: the vault is not on a local file system.' };
			return;
		}
		this.socketCurrent = { state: 'starting' };
		try {
			preparePrivateDir(node.fs, node.os, paths.dir);
			await clearStaleSocket(node.fs, node.net, paths.socketPath);
			const server = new McpHttpServer({ http: node.http, socketPath: paths.socketPath, dispatcher });
			await server.start();
			// The folder already keeps other users out; the socket's own mode does too.
			if (paths.platform !== 'win32') node.fs.chmodSync(paths.socketPath, 0o600);
			this.socketServer = server;
			this.socketCurrent = { state: 'running', path: paths.socketPath };
		} catch (e) {
			this.socketCurrent = {
				state: 'error',
				message: `The desktop app connection could not start: ${e instanceof Error ? e.message : String(e)}`,
			};
		}
	}

	private paths(node: DesktopNode): LocalPaths | null {
		const adapter = this.plugin.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) return null;
		return localPaths(node.os, node.path, adapter.getBasePath());
	}

	private createDispatcher(): McpDispatcher {
		const engine = this.plugin.queryEngine;
		const vaultName = this.plugin.app.vault.getName();
		return new McpDispatcher(
			{ name: 'simple-graph-builder', title: `Obsidian vault "${vaultName}"`, version: this.plugin.manifest.version },
			createToolRegistry(engine, new GraphWriter(this.plugin, path => this.plugin.querySource.isVisible(path)), {
				enabled: () => this.plugin.settings.mcpPdfConversion === true,
				convert: path => this.convertPdf(path),
			}),
			() => {
				const overview = engine.overview();
				return buildInstructions(
					vaultName,
					{ notes: overview.notes.total, entities: overview.entities },
					this.plugin.settings.mcpGraphWrites,
					this.plugin.settings.mcpPdfConversion,
					this.plugin.settings.mcpDreaming,
				);
			}
		);
	}

	private async convertPdf(rawPath: string) {
		const { vault } = this.plugin.app;
		const path = normalizeVaultPath(rawPath);
		const allowed = (path: string) => isVaultContentPath(vault.configDir, normalizeVaultPath(path))
			&& userExclusion(this.plugin, path).status === 'ok';
		const unavailable = { error: 'PDF not found or outside agent access. Give the path relative to the vault.' };
		if (!path.toLowerCase().endsWith('.pdf') || !allowed(path)) return unavailable;
		const file = vault.getFileByPath(path) ?? vault.getFiles().find(file => normalizeVaultPath(file.path) === path);
		if (!isPdfFile(file)) return unavailable;
		const result = await this.plugin.pdfConverter.convert(file, (source, destination) => (
			this.plugin.settings.mcpEnabled && this.plugin.settings.mcpPdfConversion === true
			&& allowed(source) && allowed(destination)
		));
		return {
			note: result.note.path,
			pages: result.pages,
			pages_without_text: result.pagesWithoutText,
			limitations: PDF_CONVERSION_LIMITS,
		};
	}

	private bridgeVaultPath(): string | null {
		const dir = this.plugin.manifest.dir;
		return dir ? `${dir}/${BRIDGE_FILENAME}` : null;
	}

	/** Absolute path of the bridge script, for the Claude Desktop config file. */
	bridgePath(): string | null {
		const adapter = this.plugin.app.vault.adapter;
		const vaultPath = this.bridgeVaultPath();
		if (!vaultPath || !(adapter instanceof FileSystemAdapter)) return null;
		return adapter.getFullPath(vaultPath);
	}

	private async writeBridge(): Promise<void> {
		const path = this.bridgeVaultPath();
		if (!path) return;
		const adapter = this.plugin.app.vault.adapter;
		try {
			if ((await adapter.exists(path)) && (await adapter.read(path)) === BRIDGE_SOURCE) return;
			await adapter.write(path, BRIDGE_SOURCE);
		} catch (e) {
			console.error('[simple-graph-builder] could not write the MCP bridge', e);
		}
	}
}

interface AppWithLocalStorage {
	loadLocalStorage?: (key: string) => unknown;
	saveLocalStorage?: (key: string, value: unknown) => void;
}

function generateToken(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
