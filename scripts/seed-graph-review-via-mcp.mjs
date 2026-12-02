/** Build the acceptance graph through the running Obsidian MCP socket. No model or API key. */
import { request } from 'node:http';
import { homedir } from 'node:os';
import { realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const vault = realpathSync(process.argv[2] ?? '/tmp/sgb-0.12.3-acceptance');
const decimals = process.argv.includes('--decimals');
// Same cyrb53 vault identity as src/graph/hashes.ts and local-socket.ts.
function hash(content) {
	let a = 0xdeadbeef, b = 0x41c6ce57;
	for (let i = 0; i < content.length; i++) { const ch = content.charCodeAt(i); a = Math.imul(a ^ ch, 2654435761); b = Math.imul(b ^ ch, 1597334677); }
	a = Math.imul(a ^ (a >>> 16), 2246822507); a ^= Math.imul(b ^ (b >>> 13), 3266489909);
	b = Math.imul(b ^ (b >>> 16), 2246822507); b ^= Math.imul(a ^ (a >>> 13), 3266489909);
	return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, '0');
}
const socketPath = join(homedir(), '.simple-graph-builder', `${hash(vault)}.sock`);
let id = 0;
const trace = [];
async function call(name, args) {
	const payload = JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
	const response = await new Promise((resolve, reject) => {
		const req = request({ socketPath, path: '/mcp', method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' } }, res => {
			let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve(JSON.parse(text)));
		}); req.on('error', reject); req.end(payload);
	});
	if (response.error || response.result?.isError) throw new Error(JSON.stringify(response));
	trace.push({ tool: name, arguments: args, result: response.result.structuredContent });
	return response.result.structuredContent;
}
await call('notes_to_analyze', {});
for (const note of decimals ? ['Sources/소수점 연구.md', 'Sources/Decimals.md'] : ['Sources/워크숍 연구.md', 'Sources/Second study.md']) {
	const task = await call('get_extraction_task', { note });
	if (decimals) {
		const korean = note.includes('소수점');
		const names = korean ? ['치아우식증', '공복혈당장애'] : ['Smoking', 'Dental caries', 'suspected diabetes', 'Dental decay'];
		const rows = korean ? [
			['치아우식증', '공복혈당장애', 'associated with', '공복혈당장애 군의 치아우식증 비율은 18.6%로 정상 군의 16.3%보다 높았다.'],
		] : [
			['Smoking', 'Dental caries', 'associated with', 'Smoking was associated with dental caries (OR 1.32, 95% CI 1.10-1.58).'],
			['Dental caries', 'suspected diabetes', 'more common with', 'Dental caries was more common with suspected diabetes (21.3% vs 16.3%).'],
			['suspected diabetes', 'Dental caries', 'associated with', 'In 2023, 21.3% of adults with suspected diabetes had dental caries.'],
			['Smoking', 'Dental caries', 'increases', 'Smoking (e.g. daily use) increases dental caries.'],
			['Dental decay', 'Dental caries', 'also called', 'Dental decay is another name for dental caries.'],
		];
		await call('submit_extraction', { note, hash: task.hash,
			entities: names.map(name => ({ name, entity_type: 'CONCEPT', description: `Synthetic workshop entity: ${name}` })),
			relationships: rows.map(([source, target, relationship, description]) => ({ source, target, relationship, description })),
		});
		continue;
	}
	const first = note.includes('워크숍');
	const entities = (first ? [
		['Type 2 diabetes', 'CONCEPT', 'The condition also abbreviated T2DM.'],
		['T2DM', 'CONCEPT', 'An abbreviation for Type 2 diabetes.'],
		['Exercise', 'METHOD', 'Physical activity in this synthetic workshop example.'],
		['운동', 'METHOD', '이 예시에서 신체 활동을 가리킨다.'],
		['혈당 조절', 'CONCEPT', '혈당을 관리하는 개념.'],
	] : [['T2DM', 'CONCEPT', 'An abbreviation for Type 2 diabetes.'], ['Exercise', 'METHOD', 'Physical activity.'], ['Blood glucose control', 'CONCEPT', 'Managing blood glucose.']])
		.map(([name, entity_type, description]) => ({ name, entity_type, description }));
	const relationships = first ? [
		{ source: 'Type 2 diabetes', target: 'Exercise', relationship: 'causes', description: 'Type 2 diabetes does not cause Exercise; Exercise helps manage Type 2 diabetes.' },
		{ source: 'T2DM', target: 'Exercise', relationship: 'benefits from', description: 'T2DM and Type 2 diabetes are the same condition in this example.' },
		{ source: 'Type 2 diabetes', target: 'T2DM', relationship: 'also called', description: 'Type 2 diabetes is also called T2DM.' },
		{ source: '운동', target: '혈당 조절', relationship: '돕는다', description: '운동은 혈당 조절에 도움을 준다.' },
	] : [
		{ source: 'T2DM', target: 'Exercise', relationship: 'benefits from', description: 'T2DM benefits from Exercise.' },
		{ source: 'Exercise', target: 'Blood glucose control', relationship: 'supports', description: 'Exercise supports Blood glucose control.' },
	];
	await call('submit_extraction', { note, hash: task.hash, entities, relationships });
}
const tracePath = join('/tmp', `${basename(vault)}${decimals ? '-decimals' : ''}-mcp-trace.json`);
writeFileSync(tracePath, JSON.stringify(trace, null, 2));
console.log(`Built graph through ${trace.length} MCP calls; trace: ${tracePath}`);
