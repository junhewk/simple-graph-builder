/**
 * The local socket Claude Desktop connects through, and the folder it lives in.
 *
 * Claude Desktop's bridge reaches Obsidian over a Unix domain socket (a named
 * pipe on Windows) instead of the TCP port, and carries no token. Access is
 * decided by the operating system instead: the socket sits in a folder only
 * this user can open, and browsers cannot reach sockets at all. That is the
 * same boundary the token draws, since a process running as this user can
 * already read the vault and Obsidian's storage directly. With nothing secret
 * in it, the Claude Desktop extension can be installed with one click and
 * never needs reinstalling when the token or port changes.
 */
import { computeHash } from '../graph/hashes';
import type { FsModule, NetModule, OsModule, PathModule } from './node-env';

/** In the home folder: outside the vault (which may sync) and outside macOS's protected folders. */
export const LOCAL_DIR_NAME = '.simple-graph-builder';

export interface LocalPaths {
	/** Private folder for the socket and the extension file. */
	dir: string;
	/** Unix socket path, or a Windows named pipe. */
	socketPath: string;
	vaultId: string;
	platform: string;
}

/** Stable for a vault at one location; another vault gets its own socket. */
export function vaultIdFor(vaultBasePath: string): string {
	return computeHash(vaultBasePath).padStart(14, '0');
}

export function localPaths(os: OsModule, path: PathModule, vaultBasePath: string): LocalPaths {
	const vaultId = vaultIdFor(vaultBasePath);
	const platform = os.platform();
	const dir = path.join(os.homedir(), LOCAL_DIR_NAME);
	const socketPath = platform === 'win32'
		? `\\\\.\\pipe\\simple-graph-builder-${vaultId}`
		: path.join(dir, `${vaultId}.sock`);
	return { dir, socketPath, vaultId, platform };
}

/**
 * Create the folder readable by this user only, or refuse one that is not
 * ours. Windows has no mode bits; named pipes are not files there, and the
 * folder only holds the extension file.
 */
export function preparePrivateDir(fs: FsModule, os: OsModule, dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (os.platform() === 'win32') return;
	const stats = fs.lstatSync(dir);
	if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error(`${dir} is not a folder.`);
	const uid = os.userInfo().uid;
	if (uid >= 0 && stats.uid !== uid) throw new Error(`${dir} belongs to another user.`);
	if ((stats.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/**
 * Remove a socket file left behind by a crash, so listening does not fail
 * with EADDRINUSE. A socket something still answers on is left alone and
 * reported as in use.
 */
export function clearStaleSocket(fs: FsModule, net: NetModule, socketPath: string): Promise<void> {
	if (socketPath.startsWith('\\\\.\\pipe\\')) return Promise.resolve();
	let stats;
	try {
		stats = fs.lstatSync(socketPath);
	} catch {
		return Promise.resolve();
	}
	if (!stats.isSocket()) return Promise.reject(new Error(`${socketPath} exists and is not a socket.`));
	return new Promise((resolve, reject) => {
		const probe = net.connect(socketPath);
		probe.once('connect', () => {
			probe.destroy();
			reject(Object.assign(new Error('Another Obsidian window is already serving this vault.'), { code: 'EADDRINUSE' }));
		});
		probe.once('error', err => {
			probe.destroy();
			if (err.code === 'ENOENT') return resolve();
			if (err.code !== 'ECONNREFUSED') return reject(err);
			try {
				fs.unlinkSync(socketPath);
				resolve();
			} catch (e) {
				reject(e instanceof Error ? e : new Error(String(e)));
			}
		});
	});
}

/** Remove the socket file after the server stops. */
export function removeSocket(fs: FsModule, socketPath: string): void {
	if (socketPath.startsWith('\\\\.\\pipe\\')) return;
	try {
		if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
	} catch {
		// Already gone.
	}
}
