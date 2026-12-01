/**
 * The ChatGPT Desktop plugin: the folder ChatGPT installs, an entry in the
 * shared personal catalog that leaves other plugins alone, nothing secret
 * inside, and a launcher that finds ChatGPT's Node.js with no PATH and
 * reaches the vault's socket.
 */
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { chatGptPluginFiles, chatGptPluginName, prepareChatGptPlugin } from '../src/mcp/chatgpt-desktop';
import { BRIDGE_SOURCE } from '../src/mcp/bridge';
import { localPaths } from '../src/mcp/local-socket';
import { McpHttpServer } from '../src/mcp/server';
import { McpDispatcher } from '../src/mcp/protocol';
import { createToolRegistry } from '../src/mcp/tools';
import { buildInstructions } from '../src/mcp/instructions';
import { QueryEngine } from '../src/query/engine';
import { graph, source } from './query-fixture';

interface Run { code: number | null; out: string; err: string }

/** Start a stdio server the way ChatGPT does: its command, args and cwd, and only the env it passes. */
function runServer(folder: string, server: any, env: Record<string, string>, messages: unknown[]): Promise<Run> {
	return new Promise((resolve, reject) => {
		const child = spawn(server.command, server.args, { cwd: path.resolve(folder, server.cwd), env: { ...env, ...server.env } });
		let out = '';
		let err = '';
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', d => { out += d; });
		child.stderr.on('data', d => { err += d; });
		child.on('error', reject);
		child.on('exit', code => resolve({ code, out, err }));
		for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n');
		child.stdin.end();
	});
}

(async () => {
	const options = {
		vaultName: '연구 노트',
		vaultId: '0123456789abcd',
		version: '0.12.0',
		author: 'Junhewk Kim',
		socketPath: '/Users/kim/.simple-graph-builder/0123456789abcd.sock',
		platform: 'darwin',
	};
	const name = chatGptPluginName(options.vaultId);
	assert.equal(name, 'simple-graph-builder-0123456789abcd', 'one plugin per vault');

	// --- the files ---
	const files = chatGptPluginFiles(options);
	assert.deepEqual(Object.keys(files).sort(), ['.codex-plugin/plugin.json', '.mcp.json', 'launch.sh', 'mcp-bridge.cjs']);
	const manifest = JSON.parse(files['.codex-plugin/plugin.json']);
	assert.equal(manifest.name, name);
	assert.equal(manifest.version, '0.12.0');
	assert.equal(manifest.mcpServers, './.mcp.json');
	assert.match(manifest.interface.displayName, /연구 노트/, 'shows the vault name');
	const config = JSON.parse(files['.mcp.json']);
	assert.deepEqual(Object.keys(config.mcpServers), [name]);
	const server = config.mcpServers[name];
	assert.equal(server.type, 'stdio');
	assert.deepEqual(server.env, { SGB_MCP_SOCKET: options.socketPath }, 'only the socket path');
	for (const name of ['CODEX_MCP_NODE_PATH', 'CODEX_ELECTRON_RESOURCES_PATH', 'CODEX_CLI_PATH', 'HOME', 'PATH']) {
		assert.ok(server.env_vars.includes(name), `passes ${name} through, as ChatGPT's own plugins do`);
	}
	assert.equal(files['mcp-bridge.cjs'], BRIDGE_SOURCE, 'the bridge, unchanged');
	assert.ok(!/token|bearer|authorization/i.test(files['.mcp.json'] + files['.codex-plugin/plugin.json']), 'no credential');
	const windows = chatGptPluginFiles({ ...options, platform: 'win32', socketPath: '\\\\.\\pipe\\simple-graph-builder-0123456789abcd' });
	assert.ok('launch.cmd' in windows && !('launch.sh' in windows), 'Windows gets a batch launcher');
	assert.deepEqual(JSON.parse(windows['.mcp.json']).mcpServers[name].args, ['/d', '/c', 'launch.cmd']);
	assert.ok(!windows['launch.cmd'].replace(/\r\n/g, '').includes('\n'), 'CRLF line endings');

	// --- the catalog ---
	// Short: the socket path inside must stay under the 104-byte limit on macOS.
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sgb-'));
	const device = { ...os, homedir: () => home };
	const node = { fs, os: device, path } as never;
	const first = localPaths(device, path, '/a/Research');
	const second = localPaths(device, path, '/b/Research');
	const catalogPath = path.join(home, '.agents', 'plugins', 'marketplace.json');
	const optionsFor = (paths: typeof first) => ({ ...options, vaultId: paths.vaultId, socketPath: paths.socketPath, platform: process.platform });

	// No catalog yet: one is created.
	const link = new URL(prepareChatGptPlugin(node, first, optionsFor(first)));
	assert.equal(link.protocol, 'codex:');
	assert.equal(link.host, 'plugins');
	assert.equal(decodeURIComponent(link.pathname.slice(1)), chatGptPluginName(first.vaultId));
	assert.equal(link.searchParams.get('marketplacePath'), catalogPath);
	let catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
	assert.equal(catalog.name, 'personal');
	assert.equal(catalog.plugins.length, 1);
	const entry = catalog.plugins[0];
	assert.deepEqual(entry.source, { source: 'local', path: `./.simple-graph-builder/chatgpt/${chatGptPluginName(first.vaultId)}` }, 'relative to the home folder');
	assert.deepEqual(entry.policy, { installation: 'AVAILABLE', authentication: 'ON_INSTALL' });
	assert.equal(entry.category, 'Productivity');
	const folder = path.join(home, entry.source.path);
	assert.ok(fs.existsSync(path.join(folder, '.codex-plugin', 'plugin.json')));

	// Installing again changes nothing in the catalog; another vault adds its own entry; others are kept.
	fs.writeFileSync(catalogPath, JSON.stringify({ name: 'mine', plugins: [{ name: 'other', source: './plugins/other' }, entry] }));
	assert.equal(prepareChatGptPlugin(node, first, optionsFor(first)), link.href, 'same link every time');
	prepareChatGptPlugin(node, second, optionsFor(second));
	catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
	assert.equal(catalog.name, 'mine', 'catalog name kept');
	assert.deepEqual(catalog.plugins.map((p: { name: string }) => p.name), ['other', chatGptPluginName(first.vaultId), chatGptPluginName(second.vaultId)]);
	assert.deepEqual(catalog.plugins[0], { name: 'other', source: './plugins/other' }, 'other plugins untouched');
	assert.deepEqual(fs.readdirSync(path.dirname(catalogPath)), ['marketplace.json'], 'no temporary files left');

	// A plugin of the same name pointing elsewhere is not taken over.
	fs.writeFileSync(catalogPath, JSON.stringify({ name: 'mine', plugins: [{ ...entry, source: { source: 'local', path: './elsewhere' } }] }));
	assert.throws(() => prepareChatGptPlugin(node, first, optionsFor(first)), /already listed/);

	// A catalog that cannot be read is left exactly as it is.
	fs.writeFileSync(catalogPath, '{ not json');
	assert.throws(() => prepareChatGptPlugin(node, first, optionsFor(first)), /Could not read/);
	assert.equal(fs.readFileSync(catalogPath, 'utf8'), '{ not json');
	fs.writeFileSync(catalogPath, '[]');
	assert.throws(() => prepareChatGptPlugin(node, first, optionsFor(first)), /not a plugin catalog/);

	// --- the launcher reaches the socket with ChatGPT's environment ---
	if (process.platform !== 'win32') {
		const written = JSON.parse(fs.readFileSync(path.join(folder, '.mcp.json'), 'utf8')).mcpServers[chatGptPluginName(first.vaultId)];
		fs.mkdirSync(first.dir, { recursive: true, mode: 0o700 });
		const engine = new QueryEngine(graph, source, { yieldFn: async () => undefined });
		const dispatcher = new McpDispatcher(
			{ name: 'simple-graph-builder', version: '0.12.0' },
			createToolRegistry(engine),
			() => buildInstructions('Test', { notes: 6, entities: 3 })
		);
		const socketServer = new McpHttpServer({ http: http as never, socketPath: first.socketPath, dispatcher });
		await socketServer.start();
		const runtime = process.env.SGB_TEST_RUNTIME || process.execPath;
		const messages = [
			{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
			{ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'graph_overview', arguments: {} } },
		];
		try {
			// The runtime ChatGPT names, with no PATH at all.
			const named = await runServer(folder, written, { HOME: home, CODEX_MCP_NODE_PATH: runtime }, messages);
			assert.equal(named.code, 0, named.err);
			const replies = named.out.split('\n').filter(Boolean).map(line => JSON.parse(line));
			assert.equal(replies.find(r => r.id === 1)?.result?.serverInfo?.name, 'simple-graph-builder', 'initialize through the launcher');
			const overview = replies.find(r => r.id === 2)?.result;
			assert.ok(overview && !overview.isError && overview.content[0].text, 'graph_overview through the launcher');

			// The runtime in ChatGPT's cache, found from HOME alone.
			const cached = path.join(home, '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'bin');
			fs.mkdirSync(cached, { recursive: true });
			fs.symlinkSync(runtime, path.join(cached, 'node'));
			const fromCache = await runServer(folder, written, { HOME: home }, messages);
			assert.equal(fromCache.code, 0, fromCache.err);
			fs.rmSync(path.join(home, '.cache'), { recursive: true });

			// Nothing to run: a clear message, not a hang.
			const none = await runServer(folder, written, { HOME: home, PATH: '' }, messages);
			assert.equal(none.code, 127);
			assert.match(none.err, /could not find Node\.js/);
		} finally {
			await socketServer.stop();
		}
	}

	fs.rmSync(home, { recursive: true, force: true });
	console.log('chatgpt-desktop: all pass');
})().catch(e => {
	console.error(e);
	process.exit(1);
});
