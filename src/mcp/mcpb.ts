/**
 * The Claude Desktop extension (.mcpb) for one vault.
 *
 * An .mcpb is a ZIP with manifest.json at the root. A `node` server is run by
 * Claude Desktop with its own built-in Node.js, so installing it needs neither
 * Node.js nor an edited claude_desktop_config.json: opening the file shows
 * Claude Desktop's install dialog. The bundle holds only the bridge and the
 * vault's socket path. It holds no token, so a copy that gets shared or left
 * in a folder gives nothing away, and it never goes stale when the token or
 * port changes.
 *
 * Spec: https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md
 */
import { BRIDGE_SOURCE } from './bridge';
import { createZip } from './zip';

export const MCPB_ENTRY = 'server/index.js';
const REPO = 'https://github.com/junhewk/simple-graph-builder';

export interface McpbOptions {
	vaultName: string;
	vaultId: string;
	/** The plugin version; a newer one installs over the old extension as an update. */
	version: string;
	author: string;
	socketPath: string;
	/** os.platform(): the socket path is only valid on the platform it was made for. */
	platform: string;
}

export function mcpbManifest(options: McpbOptions): Record<string, unknown> {
	return {
		manifest_version: '0.3',
		// One extension per vault, so two vaults can both be installed.
		name: `simple-graph-builder-${options.vaultId}`,
		display_name: `Obsidian: ${options.vaultName}`,
		version: options.version,
		description: `Search the notes and knowledge graph of the Obsidian vault "${options.vaultName}" with Simple Graph Builder. Obsidian must be open.`,
		author: { name: options.author },
		homepage: REPO,
		documentation: `${REPO}/blob/master/docs/AGENT_ACCESS.md`,
		license: 'MIT',
		server: {
			type: 'node',
			entry_point: MCPB_ENTRY,
			mcp_config: {
				command: 'node',
				args: [`\${__dirname}/${MCPB_ENTRY}`],
				env: { SGB_MCP_SOCKET: options.socketPath },
			},
		},
		compatibility: { platforms: [options.platform] },
	};
}

export function buildMcpb(options: McpbOptions, modified?: Date): Uint8Array {
	const encoder = new TextEncoder();
	return createZip([
		{ name: 'manifest.json', data: encoder.encode(JSON.stringify(mcpbManifest(options), null, 2) + '\n') },
		{ name: MCPB_ENTRY, data: encoder.encode(BRIDGE_SOURCE) },
	], modified);
}

/** A readable name that is valid on every file system. */
export function mcpbFileName(vaultName: string): string {
	// eslint-disable-next-line no-control-regex -- control characters are not allowed in Windows file names
	const safe = vaultName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
	return `Simple Graph Builder - ${safe || 'vault'}.mcpb`;
}
