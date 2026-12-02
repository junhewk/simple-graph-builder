/** A new, empty graph for the 0.12.2 native acceptance check. Seed it through MCP after opening. */
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? '/tmp/sgb-0.12.2-acceptance');
if (existsSync(out) && readdirSync(out).length) throw new Error('Use a new or empty folder; existing vaults are never overwritten.');
const write = (path, text) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), text); };
const plugin = '.obsidian/plugins/simple-graph-builder';
mkdirSync(join(out, plugin), { recursive: true });
for (const file of ['main.js', 'manifest.json', 'styles.css']) copyFileSync(join(repo, file), join(out, plugin, file));
write('.obsidian/community-plugins.json', JSON.stringify(['simple-graph-builder']));
write('.obsidian/core-plugins.json', JSON.stringify(['file-explorer', 'global-search', 'switcher', 'command-palette', 'markdown-importer']));
write(`${plugin}/data.json`, JSON.stringify({ settings: { settingsVersion: 9, apiProvider: 'claude', apiKeys: {}, autoAnalyzeOnSave: false, enableEmbeddings: false, enableEntityNotes: true, entityFolder: 'Entities', writeRelationshipsSection: true, mcpEnabled: true, mcpPort: 27222, mcpGraphWrites: true, openGraphInMain: false, showReleaseNotes: false, excludedPatterns: ['Private/**'] }, graph: { version: 3, nodes: [], edges: [] }, hashes: { hashes: [] } }, null, 2));
write('Sources/워크숍 연구.md', `---\ntags: [workshop-fixture]\n---\n# Workshop paper\n\nThis is synthetic workshop text, not clinical advice.\n\n## Abstract\n\n${'This introduction describes the workshop background and its research methods. '.repeat(18)}\n\n## Page 2\n[Open PDF page](워크숍%20연구.pdf#page=2)\n\nType 2 diabetes is also called T2DM. In this exercise, Type 2 diabetes does not cause Exercise; Exercise helps manage Type 2 diabetes.\n\n## Page 3\n\n운동은 혈당 조절에 도움을 준다. 제2형 당뇨병과 운동의 관계를 검토한다.\n`);
write('Sources/Second study.md', '# Second workshop note\n\nThese are synthetic workshop statements. T2DM benefits from Exercise. Exercise supports Blood glucose control. The students compare concepts and trace relationships to these sentences.\n');
write('Private/Excluded.md', '# Private\n\nAn excluded note must never be offered as evidence. Type 2 diabetes causes Exercise is deliberately wrong.\n');
write('Start.md', '# Graph review and merge acceptance\n\nThis is a disposable synthetic test vault. There are no provider keys.\n\nAfter opening the vault, run `node scripts/seed-graph-review-via-mcp.mjs /tmp/sgb-0.12.2-acceptance` from the repository. The script uses the real local MCP endpoint, not a stored graph fixture.\n\nOpen the graph. Review the deliberately wrong `Type 2 diabetes causes Exercise` relationship and change `causes` to `benefits from`. Review its passage, check source navigation and Undo. Merge `T2DM` into `Type 2 diabetes`, compare aliases, types, counts and notes, confirm, then Undo. Repeat in the sidebar and a main tab. Test Esc, target search, path review and edge selection.\n\nThe Page 2 note is synthetic converted-PDF-shaped text; it exercises page metadata without a real source PDF.\n');
console.log(out);
