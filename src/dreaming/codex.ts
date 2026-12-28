/**
 * Asks ChatGPT, on the user's own plan, through the codex program that ChatGPT
 * Desktop installs. It is already signed in there, so no API key is involved.
 *
 * The program is started without a shell and spoken to over its App Server
 * interface, one JSON message a line. It gets the text of the question and
 * nothing else: an empty folder to stand in, a sandbox that cannot write or
 * reach the network, no approval to ask for more, and its tools switched off.
 * If the model tries to use one all the same, its answer is thrown away.
 */
import { LOCAL_DIR_NAME } from '../mcp/local-socket';
import type { ChildProcess, DesktopNode } from '../mcp/node-env';

export type CodexFailure = 'missing' | 'signed-out' | 'limit' | 'failed';
export class CodexError extends Error {
	constructor(readonly kind: CodexFailure, message: string) { super(message); }
}

export interface PlanUsage {
	/** Percent of the fuller of the plan's windows. */
	used: number;
	/** When that window starts over, in ms. */
	resetsAt?: number;
}

/** What the worker needs; tests give their own. */
export interface ModelSession {
	models(): Promise<string[]>;
	usage(): Promise<PlanUsage | undefined>;
	/** The model's answer, as JSON text in the form of `schema`. */
	ask(model: string, instructions: string, text: string, schema: unknown): Promise<string>;
	close(): void;
}

const REPLY_TIMEOUT = 60_000;
const ANSWER_TIMEOUT = 15 * 60_000;
/** Switched off for each question. A name one version does not know is ignored there. */
const FEATURES = [
	'shell_tool', 'unified_exec', 'code_mode_host', 'plugins', 'apps', 'multi_agent', 'multi_agent_v2', 'goals', 'sleep_tool', 'view_image',
	'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'hooks', 'image_generation', 'workspace_dependencies',
	'tool_suggest', 'memories', 'skill_mcp_dependency_install',
];
/** Passed on to the program; API keys in the environment are not. */
const ENV = [
	'HOME', 'PATH', 'USER', 'LANG', 'TMPDIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
	'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH',
];
const HARMLESS_ITEMS = new Set(['userMessage', 'reasoning', 'agentMessage', 'plan', 'contextCompaction']);

/** The codex program on this computer: the one the user named, then ChatGPT Desktop's, then a separate installation. */
export function findCodex(node: Pick<DesktopNode, 'fs' | 'os' | 'path' | 'env'>, named = ''): string | undefined {
	const { fs, os, path, env } = node;
	const home = os.homedir();
	const inApp = ['Contents', 'Resources', 'codex-cli', 'bin', 'codex'];
	const known = os.platform() === 'darwin' ? [
		path.join('/Applications', 'ChatGPT.app', ...inApp), path.join(home, 'Applications', 'ChatGPT.app', ...inApp),
		'/opt/homebrew/bin/codex', '/usr/local/bin/codex', path.join(home, '.local', 'bin', 'codex'),
	] : os.platform() === 'win32' ? [
		...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')] : []),
		path.join(home, '.local', 'bin', 'codex.exe'),
	] : ['/usr/local/bin/codex', '/usr/bin/codex', path.join(home, '.local', 'bin', 'codex')];
	return [named.trim(), ...known].filter(Boolean).find(file => {
		try {
			return !fs.statSync(file).isDirectory();
		} catch {
			return false;
		}
	});
}

interface Message {
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { message?: string };
}
interface Turn { threadId: string; answer?: string; finish: (result: string | CodexError) => void }
interface RateWindow { usedPercent?: number; resetsAt?: number | null }

export class CodexSession implements ModelSession {
	private nextId = 1;
	private buffer = '';
	private problem = '';
	private ended?: CodexError;
	private servers: string[] = [];
	private readonly replies = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: number }>();
	private readonly turns = new Map<string, Turn>();

	private constructor(private readonly child: ChildProcess, private readonly folder: string) {
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', chunk => this.receive(chunk));
		child.stderr.on('data', chunk => { this.problem = (this.problem + chunk).slice(-500); });
		child.stdin.on('error', () => this.end('ChatGPT\'s codex program stopped.'));
		child.on('error', error => this.end(`ChatGPT's codex program did not start: ${error.message}`));
		child.on('exit', () => this.end(`ChatGPT's codex program stopped. ${this.problem}`.trim()));
	}

	static async open(node: DesktopNode, version: string, named?: string): Promise<CodexSession> {
		const program = findCodex(node, named);
		if (!program) throw new CodexError('missing', 'ChatGPT Desktop is not installed on this computer.');
		const folder = node.path.join(node.os.homedir(), LOCAL_DIR_NAME, 'dreaming');
		node.fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
		const env = Object.fromEntries(ENV.flatMap(name => {
			const value = node.env[name];
			return value === undefined ? [] : [[name, value]];
		}));
		const session = new CodexSession(node.childProcess.spawn(program, ['app-server'], { cwd: folder, env, windowsHide: true }), folder);
		try {
			await session.request('initialize', { clientInfo: { name: 'simple_graph_builder', title: 'Simple Graph Builder', version } });
			session.send({ method: 'initialized' });
			const { account } = await session.request('account/read', {}) as { account?: { type?: string } | null };
			// An API key there would bill the user for each question.
			if (account?.type !== 'chatgpt') throw new CodexError('signed-out', 'Open ChatGPT Desktop and sign in with your ChatGPT account.');
			const { config } = await session.request('config/read', { includeLayers: false }) as { config?: { mcp_servers?: object } };
			session.servers = Object.keys(config?.mcp_servers ?? {});
			return session;
		} catch (error) {
			session.close();
			throw error;
		}
	}

	async models(): Promise<string[]> {
		const { data } = await this.request('model/list', {}) as { data?: { id?: string; model?: string }[] };
		return (data ?? []).flatMap(item => item.model ?? item.id ?? []);
	}

	async usage(): Promise<PlanUsage | undefined> {
		const { rateLimits } = await this.request('account/rateLimits/read', undefined) as {
			rateLimits?: { primary?: RateWindow | null; secondary?: RateWindow | null };
		};
		const windows = [rateLimits?.primary, rateLimits?.secondary].flatMap(item => (typeof item?.usedPercent === 'number' ? [item] : []));
		if (!windows.length) return;
		const fullest = windows.reduce((a, b) => (b.usedPercent! > a.usedPercent! ? b : a));
		return { used: fullest.usedPercent!, ...(fullest.resetsAt ? { resetsAt: fullest.resetsAt * 1000 } : {}) };
	}

	async ask(model: string, instructions: string, text: string, schema: unknown): Promise<string> {
		const config: Record<string, unknown> = { web_search: 'disabled', project_doc_max_bytes: 0 };
		for (const name of FEATURES) config[`features.${name}`] = false;
		for (const name of this.servers) config[`mcp_servers.${name}.enabled`] = false;
		const { thread } = await this.request('thread/start', {
			model, modelProvider: 'openai', cwd: this.folder, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true,
			serviceName: 'simple_graph_builder', baseInstructions: instructions, config,
		}) as { thread: { id: string } };
		let timer = 0;
		const answer = new Promise<string>((resolve, reject) => {
			const finish = (result: string | CodexError) => {
				window.clearTimeout(timer);
				this.turns.delete(thread.id);
				if (typeof result === 'string') resolve(result);
				else reject(result);
			};
			this.turns.set(thread.id, { threadId: thread.id, finish });
			timer = window.setTimeout(() => finish(new CodexError('failed', 'ChatGPT took too long to answer.')), ANSWER_TIMEOUT);
		});
		// If the start fails as well, that error is the one to report.
		answer.catch(() => undefined);
		try {
			await this.request('turn/start', {
				threadId: thread.id, effort: 'medium', outputSchema: schema,
				sandboxPolicy: { type: 'readOnly', networkAccess: false }, input: [{ type: 'text', text }],
			});
		} catch (error) {
			this.turns.get(thread.id)?.finish(error instanceof CodexError ? error : new CodexError('failed', String(error)));
		}
		return answer;
	}

	close(): void {
		this.end('Dreaming stopped.');
		this.child.kill();
	}

	private send(message: Message): void {
		this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	private request(method: string, params: Record<string, unknown> | undefined): Promise<unknown> {
		if (this.ended) return Promise.reject(this.ended);
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = window.setTimeout(() => {
				this.replies.delete(id);
				reject(new CodexError('failed', 'ChatGPT\'s codex program did not answer.'));
			}, REPLY_TIMEOUT);
			this.replies.set(id, { resolve, reject, timer });
			this.send({ id, method, params });
		});
	}

	private receive(chunk: string): void {
		this.buffer += chunk;
		let end: number;
		while ((end = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, end).trim();
			this.buffer = this.buffer.slice(end + 1);
			if (!line) continue;
			try {
				this.handle(JSON.parse(line) as Message);
			} catch (error) {
				console.debug('Simple Graph Builder: could not read a message from codex', error);
			}
		}
	}

	private handle(message: Message): void {
		if (message.method === undefined) {
			const reply = this.replies.get(message.id as number);
			if (!reply) return;
			this.replies.delete(message.id as number);
			window.clearTimeout(reply.timer);
			if (message.error) reply.reject(new CodexError('failed', message.error.message ?? 'ChatGPT refused the request.'));
			else reply.resolve(message.result ?? {});
			return;
		}
		// It asks for something only when it wants more than it was given.
		if (message.id !== undefined) {
			this.child.stdin.write(`${JSON.stringify({ id: message.id, error: { code: -32601, message: 'Not available.' } })}\n`);
			return;
		}
		const turn = this.turns.get(message.params?.threadId as string);
		if (!turn) return;
		const item = message.params?.item as { type?: string; text?: string } | undefined;
		if (message.method === 'item/started' && item?.type && !HARMLESS_ITEMS.has(item.type)) {
			const { turnId } = message.params as { turnId?: string };
			this.request('turn/interrupt', { threadId: turn.threadId, turnId }).catch(() => undefined);
			turn.finish(new CodexError('failed', `The model tried to use a tool (${item.type}).`));
		} else if (message.method === 'item/completed' && item?.type === 'agentMessage') {
			turn.answer = item.text;
		} else if (message.method === 'turn/completed') {
			const { status, error } = (message.params?.turn ?? {}) as { status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null };
			if (status === 'completed' && turn.answer !== undefined) { turn.finish(turn.answer); return; }
			const info = JSON.stringify(error?.codexErrorInfo ?? '');
			turn.finish(new CodexError(
				/usageLimit/i.test(info) ? 'limit' : /unauthorized/i.test(info) ? 'signed-out' : 'failed', error?.message ?? 'ChatGPT did not finish its answer.'));
		}
	}

	private end(why: string): void {
		if (this.ended) return;
		this.ended = new CodexError('failed', why);
		for (const { reject, timer } of this.replies.values()) { window.clearTimeout(timer); reject(this.ended); }
		this.replies.clear();
		for (const turn of [...this.turns.values()]) turn.finish(this.ended);
	}
}
