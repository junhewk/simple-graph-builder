/**
 * A minimal ZIP writer: stored (uncompressed) entries only.
 *
 * An .mcpb bundle is a ZIP of two small text files, so compression buys
 * nothing. Writing the format directly keeps the plugin free of a dependency
 * and of Node APIs, and the output is the same bytes on every platform.
 */

export interface ZipEntry {
	/** Forward-slash path inside the archive. */
	name: string;
	data: Uint8Array;
}

const UTF8_NAMES = 0x0800;
const VERSION = 20;
/** "Made by" Unix, so extracted files get the permissions below. */
const MADE_BY_UNIX = (3 << 8) | VERSION;
const FILE_MODE = 0o100644;

export function createZip(entries: ZipEntry[], modified = new Date()): Uint8Array {
	const encoder = new TextEncoder();
	const { time, date } = dosDateTime(modified);
	const locals: Uint8Array[] = [];
	const centrals: Uint8Array[] = [];
	let offset = 0;

	for (const entry of entries) {
		const name = encoder.encode(entry.name);
		const crc = crc32(entry.data);
		const size = entry.data.length;

		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint16(4, VERSION, true);
		local.setUint16(6, UTF8_NAMES, true);
		local.setUint16(8, 0, true); // stored
		local.setUint16(10, time, true);
		local.setUint16(12, date, true);
		local.setUint32(14, crc, true);
		local.setUint32(18, size, true);
		local.setUint32(22, size, true);
		local.setUint16(26, name.length, true);
		local.setUint16(28, 0, true);
		const localBytes = concat([new Uint8Array(local.buffer), name, entry.data]);
		locals.push(localBytes);

		const central = new DataView(new ArrayBuffer(46));
		central.setUint32(0, 0x02014b50, true);
		central.setUint16(4, MADE_BY_UNIX, true);
		central.setUint16(6, VERSION, true);
		central.setUint16(8, UTF8_NAMES, true);
		central.setUint16(10, 0, true);
		central.setUint16(12, time, true);
		central.setUint16(14, date, true);
		central.setUint32(16, crc, true);
		central.setUint32(20, size, true);
		central.setUint32(24, size, true);
		central.setUint16(28, name.length, true);
		central.setUint16(30, 0, true); // extra
		central.setUint16(32, 0, true); // comment
		central.setUint16(34, 0, true); // disk
		central.setUint16(36, 0, true); // internal attributes
		central.setUint32(38, (FILE_MODE << 16) >>> 0, true);
		central.setUint32(42, offset, true);
		centrals.push(concat([new Uint8Array(central.buffer), name]));

		offset += localBytes.length;
	}

	const directory = concat(centrals);
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(4, 0, true);
	end.setUint16(6, 0, true);
	end.setUint16(8, entries.length, true);
	end.setUint16(10, entries.length, true);
	end.setUint32(12, directory.length, true);
	end.setUint32(16, offset, true);
	end.setUint16(20, 0, true);

	return concat([...locals, directory, new Uint8Array(end.buffer)]);
}

let table: Uint32Array | null = null;

export function crc32(data: Uint8Array): number {
	if (!table) {
		table = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			table[n] = c >>> 0;
		}
	}
	let crc = 0xffffffff;
	for (let i = 0; i < data.length; i++) crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

/** Local time, two-second resolution, as ZIP stores it. */
function dosDateTime(d: Date): { time: number; date: number } {
	const year = Math.max(1980, d.getFullYear());
	return {
		time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
		date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
	};
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}
