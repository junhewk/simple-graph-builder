/**
 * The Claude Desktop extension: a valid ZIP, a manifest Claude Desktop can
 * run with its own Node.js, nothing secret inside, and a bridge that works
 * when extracted from the bundle.
 */
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { spawn, spawnSync } from 'child_process';
import { buildMcpb, mcpbFileName, mcpbManifest, MCPB_ENTRY } from '../src/mcp/mcpb';
import { BRIDGE_SOURCE } from '../src/mcp/bridge';
import { createZip, crc32 } from '../src/mcp/zip';
import { McpHttpServer } from '../src/mcp/server';
import { McpDispatcher } from '../src/mcp/protocol';
import { createToolRegistry } from '../src/mcp/tools';
import { buildInstructions } from '../src/mcp/instructions';
import { QueryEngine } from '../src/query/engine';
import { graph, source } from './query-fixture';

interface Entry { name: string; data: Buffer; method: number; crc: number; flags: number }

/** Reads the central directory the way unzip does, then each local header it points to. */
function readZip(zip: Buffer): Entry[] {
	const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	assert.ok(end >= 0, 'end of central directory');
	const count = zip.readUInt16LE(end + 10);
	let at = zip.readUInt32LE(end + 16);
	assert.equal(at + zip.readUInt32LE(end + 12), end, 'central directory ends where the end record starts');
	const entries: Entry[] = [];
	for (let i = 0; i < count; i++) {
		assert.equal(zip.readUInt32LE(at), 0x02014b50, 'central header signature');
		const flags = zip.readUInt16LE(at + 8);
		const method = zip.readUInt16LE(at + 10);
		const crc = zip.readUInt32LE(at + 16);
		const size = zip.readUInt32LE(at + 24);
		const nameLength = zip.readUInt16LE(at + 28);
		const extra = zip.readUInt16LE(at + 30);
		const comment = zip.readUInt16LE(at + 32);
		const local = zip.readUInt32LE(at + 42);
		const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
		assert.equal(zip.readUInt32LE(local), 0x04034b50, 'local header signature');
		assert.equal(zip.readUInt32LE(local + 14), crc, 'local and central CRC agree');
		const localNameLength = zip.readUInt16LE(local + 26);
		const start = local + 30 + localNameLength + zip.readUInt16LE(local + 28);
		entries.push({ name, data: zip.subarray(start, start + size), method, crc, flags });
		at += 46 + nameLength + extra + comment;
	}
	return entries;
}

/** zlib's own CRC-32 (Node 20.15+), as an independent reference; the pinned @types/node predates it. */
const referenceCrc32 = (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32;
/** Values from Python's zlib.crc32, for Node versions without one. */
const KNOWN_CRCS: Record<string, number> = { '': 0, a: 0xe8b7be43, 'The quick brown fox': 0xb74574de };

(async () => {
	// --- CRC-32 against a reference ---
	for (const [sample, expected] of Object.entries(KNOWN_CRCS)) {
		assert.equal(crc32(Buffer.from(sample, 'utf8')), expected, `crc32 of ${JSON.stringify(sample)}`);
	}
	if (referenceCrc32) {
		for (const sample of [BRIDGE_SOURCE, '한글 볼트']) {
			const bytes = Buffer.from(sample, 'utf8');
			assert.equal(crc32(bytes), referenceCrc32(bytes), `crc32 of ${JSON.stringify(sample.slice(0, 20))}`);
		}
	}

	const options = {
		vaultName: '연구 노트',
		vaultId: '0123456789abcd',
		version: '0.11.1',
		author: 'Junhewk Kim',
		socketPath: '/Users/kim/.simple-graph-builder/0123456789abcd.sock',
		platform: 'darwin',
	};
	const modified = new Date(2026, 10, 30, 12, 34, 56);
	const bundle = Buffer.from(buildMcpb(options, modified));
	assert.deepEqual(Buffer.from(buildMcpb(options, modified)), bundle, 'same input, same bytes');

	// --- the archive ---
	const entries = readZip(bundle);
	assert.deepEqual(entries.map(e => e.name), ['manifest.json', MCPB_ENTRY], 'manifest at the root, then the server');
	for (const entry of entries) {
		assert.equal(entry.method, 0, `${entry.name} is stored`);
		assert.equal(entry.crc, crc32(entry.data), `${entry.name} CRC matches its data`);
		if (referenceCrc32) assert.equal(entry.crc, referenceCrc32(entry.data), `${entry.name} CRC matches zlib's`);
		assert.equal(entry.flags & 0x0800, 0x0800, `${entry.name} name flagged UTF-8`);
	}
	assert.equal(entries[1].data.toString('utf8'), BRIDGE_SOURCE, 'the bundled server is the bridge, unchanged');

	// The system unzip agrees, where there is one.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgb-mcpb-'));
	const file = path.join(dir, mcpbFileName(options.vaultName));
	fs.writeFileSync(file, bundle);
	const unzip = spawnSync('unzip', ['-t', file], { encoding: 'utf8' });
	if (!unzip.error) assert.equal(unzip.status, 0, `unzip -t: ${unzip.stdout}${unzip.stderr}`);

	// --- the manifest ---
	const manifestText = entries[0].data.toString('utf8');
	assert.deepEqual(JSON.parse(manifestText), mcpbManifest(options), 'manifest.json is the manifest');
	const manifest = JSON.parse(manifestText);
	assert.equal(manifest.manifest_version, '0.3');
	for (const field of ['name', 'version', 'description']) assert.equal(typeof manifest[field], 'string', `${field} present`);
	assert.equal(typeof manifest.author?.name, 'string', 'author.name present');
	assert.equal(manifest.name, 'simple-graph-builder-0123456789abcd', 'one extension per vault');
	assert.match(manifest.display_name, /연구 노트/, 'shows the vault name');
	assert.equal(manifest.version, '0.11.1');
	assert.equal(manifest.server.type, 'node', 'runs on Claude Desktop’s built-in Node.js');
	assert.equal(manifest.server.entry_point, MCPB_ENTRY);
	assert.equal(manifest.server.mcp_config.command, 'node');
	assert.deepEqual(manifest.server.mcp_config.args, ['${__dirname}/server/index.js']);
	assert.deepEqual(manifest.server.mcp_config.env, { SGB_MCP_SOCKET: options.socketPath }, 'only the socket path, no token or URL');
	assert.equal(manifest.compatibility?.runtimes, undefined, 'no Node.js version required, so Claude Desktop never asks for a system install');
	assert.deepEqual(manifest.compatibility.platforms, ['darwin'], 'only the platform the socket path is for');
	assert.equal(manifest.user_config, undefined, 'nothing to type at install');
	assert.ok(!/token|bearer|authorization/i.test(entries[0].data.toString('utf8')), 'manifest mentions no credential');

	// --- file names ---
	assert.equal(mcpbFileName('연구 노트'), 'Simple Graph Builder - 연구 노트.mcpb');
	assert.equal(mcpbFileName('a/b:c*?'), 'Simple Graph Builder - a_b_c__.mcpb');
	assert.equal(mcpbFileName('Notes. '), 'Simple Graph Builder - Notes.mcpb', 'no trailing dot or space (Windows)');
	assert.equal(mcpbFileName(''), 'Simple Graph Builder - vault.mcpb');

	// --- an empty archive is still valid ---
	assert.deepEqual(readZip(Buffer.from(createZip([], modified))), []);

	// --- the bridge, extracted from the bundle, reaches a socket server ---
	const serverPath = path.join(dir, 'server', 'index.js');
	fs.mkdirSync(path.dirname(serverPath));
	fs.writeFileSync(serverPath, entries[1].data);
	const socketPath = path.join(dir, 'v.sock');
	const engine = new QueryEngine(graph, source, { yieldFn: async () => undefined });
	const dispatcher = new McpDispatcher(
		{ name: 'simple-graph-builder', version: '0.11.1' },
		createToolRegistry(engine),
		() => buildInstructions('Test', { notes: 6, entities: 3 })
	);
	const server = new McpHttpServer({ http: http as never, socketPath, dispatcher });
	await server.start();
	const replies = await new Promise<any[]>((resolve, reject) => {
		// The env Claude Desktop would pass: what the manifest says, nothing inherited.
		// HOME keeps the bridge's memory of its last answers out of the real home folder.
		const child = spawn(process.execPath, [serverPath], { env: { SGB_MCP_SOCKET: socketPath, HOME: dir, USERPROFILE: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
		let out = '';
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', d => { out += d; });
		child.on('error', reject);
		child.on('exit', () => resolve(out.split('\n').filter(Boolean).map(line => JSON.parse(line))));
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n');
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
		child.stdin.end();
	});
	await server.stop();
	assert.equal(replies.find(r => r.id === 1)?.result?.serverInfo?.name, 'simple-graph-builder', 'initialize through the bundled bridge');
	assert.ok(replies.find(r => r.id === 2)?.result?.tools?.length > 0, 'tools listed through the bundled bridge');

	fs.rmSync(dir, { recursive: true, force: true });
	console.log('mcpb: all pass');
})().catch(e => {
	console.error(e);
	process.exit(1);
});
