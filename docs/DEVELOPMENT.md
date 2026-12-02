# Development

```bash
npm install
npm run dev     # watch build
npm run build   # production build (typecheck + bundle)
npm test        # wire-level and engine tests
npm test -- gemini   # run one suite
npm run lint    # includes the type-aware checks the Obsidian review bot runs
npm run eval    # live end-to-end check against the real provider APIs
```

`npm test` bundles each `tests/*.test.ts` with esbuild, stubbing Obsidian's `requestUrl` so outgoing requests can be captured, then asserts the exact JSON each provider adapter builds. No test framework is involved — esbuild is already a dev dependency, and the plugin ships its whole bundle.

These are deliberately wire-level, because that is where the bugs are: a parameter a model rejects, a tool result dropped from a loop, embeddings written at the wrong vector width. Each suite exits non-zero on failure, and the release workflow runs them before publishing.

`tests/layout.test.ts` is the exception: it scores the graph layout (the ForceAtlas2 and spacing passes the view runs) instead of asserting a payload. It generates a vault-shaped graph, lays it out headlessly, and measures how many nodes are individually visible, how many have room for their label, how long edges are relative to typical node spacing, and how well clusters separate — against thresholds and against the layout the previous release shipped. To see the numbers at real-vault scale, bundle it and run it directly:

```bash
npx esbuild tests/layout.test.ts --bundle --platform=node --outfile=/tmp/layout.cjs
SGB_LAYOUT_BENCH=1 node /tmp/layout.cjs
```

`tests/query.test.ts` and the `tests/mcp-*.test.ts` suites cover search and agent access against an in-memory vault that includes an excluded folder. `mcp-http` starts a real server on a free port, checks every rejection path (token, Host/Origin, method, content type, size), and drives the Claude Desktop bridge as a child process, over the port and over the local socket, including a socket left behind by a crash. `mcpb` builds the Claude Desktop extension, reads it back as a ZIP, checks its manifest holds no credential, and runs the bridge extracted from it. `chatgpt-desktop` writes the ChatGPT Desktop plugin into a temporary home, checks that the shared plugin list keeps other entries and that an unreadable one is left alone, and runs the launcher with only the environment ChatGPT passes: with a named runtime, with the runtime in ChatGPT's cache, and with none. Set `SGB_TEST_RUNTIME=/Applications/ChatGPT.app/Contents/Resources/node` to run it with ChatGPT's own Node.js. `secrets` covers API keys and the agent token moving from `data.json` and local storage into secret storage and never coming back. `tests/query-reached.test.ts` covers the graph view's [reached-through-the-graph](SEARCH.md#reached-through-the-graph) results on a graph where text matches outnumber the result limit, including that a hub every node touches is ranked below specific neighbors.

Settings, the graph and the analysis records share `data.json`, which Obsidian
reads and writes as a whole. All access goes through `src/data-store.ts`. It
runs reads and writes one at a time, so one writer cannot save over another's
change. A write is a synchronous mutator applied to a fresh load, so slow work
such as a model call cannot hold up other writes. `tests/data-concurrency.test.ts` drives
the rename handler, graph flush and settings save against a store whose loads
and saves finish in random order. `tests/hash-unicode.test.ts` covers analysis
records stored and looked up in both Unicode forms.

The graph view's own logic is tested where it can run under node:

- `tests/graph-display.test.ts`: display settings (defaults, clamping, malformed values), color conversion, cluster detection, and that the edge weights behind **Link length** and **Cluster pull** really change how long ForceAtlas2 settles an edge.
- `tests/positions.test.ts`: the remembered-positions file, and where new nodes are placed around a remembered layout.
- `tests/layout-incremental.test.ts`: six-node and larger extraction batches keep
  remembered coordinates, bounded extent and newcomer clearance through spacing
  and the force fallback. Fixed coordinates retain their original precision.
- `tests/graph-refresh.test.ts`: the plugin change signal, trailing debounce,
  pick/modal barriers and handoffs, real mutation notifications, camera and
  exploration preservation through a headless redraw, and startup note repair.
- `tests/graph-framing.test.ts`: the sidebar inspector cap and minimum pan into
  the uncovered strip, including a neighbourhood too large to fit without zoom.
- `tests/graph-inspector.test.ts`: expanded descriptions, note mentions and
  relationship sources survive row insertions and inspector collapse/expand.

The live layout itself (`src/graph/live-layout.ts`) needs a browser `Worker`, so no suite runs it. Check it in Obsidian: open a large vault's graph with `graph-layout.json` deleted and watch it settle, then reopen it and confirm nothing moves.

`npm run eval` is the opposite end: it bundles `tests/*.eval.ts` against a stub whose `requestUrl` performs real HTTP, then runs the full extraction pipeline against every provider you have a key for in the environment. Providers without a key are skipped, so it is safe to run with just one.

```bash
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... GEMINI_API_KEY=... DEEPSEEK_API_KEY=... npm run eval
```

## Before a release

For graph review and merging, [the 0.12.2 acceptance report](TESTING-0.12.2.md)
records the provider-free sidebar/main-tab checks and screenshots. Use
`scripts/make-graph-review-test-vault.mjs` with a new directory, open that vault
in Obsidian, then run `scripts/seed-graph-review-via-mcp.mjs` against it to build
the fixture through the real local MCP endpoint. Check correction, retraction,
merge comparison and Undo, including after reload with entity-note write-back on.

[The 0.12.3 acceptance report](TESTING-0.12.3.md) adds Korean/English decimal
passages, reused source tabs, completion wording, refused Undo and status-bar
clearance. After seeding the base fixture and letting its layout settle, run the
seed script again with `--decimals` to add six entities and two notes through
MCP. Refresh the graph and compare existing coordinates before/after settling,
merge, Undo and reload. Newcomer spacing must keep the remembered frame fixed;
the global prescale/component-pack passes run only for a full layout. Changing
force controls still intentionally rearranges the full graph.

[The 0.12.4 acceptance report](TESTING-0.12.4.md) checks automatic refresh,
startup NOTE nodes and pan-only sidebar framing. Leave the view open during the
MCP additions: compare camera, selection and coordinates without running a
command. Repeat with merge/path picking and review/merge dialogs active. Restart
with the sidebar leaf restored and record its first render count, then test
**Show notes** off. In a 300 px sidebar, select a Korean node with four or more
relationships, measure the uncovered strip and last-row status-bar clearance,
and repeat in a main tab. Recheck correction, merge, Undo and refusal after a
later extraction. Use the production files that will be staged for release.

`npm test -- pdf-layout` checks Markdown escaping, column order, running
headers and footers, footnotes, and Korean line reflow. For an Obsidian check,
convert a text PDF and a PDF with both OCR and image-only pages. Confirm the
page links open the corresponding PDF pages and a second conversion preserves
the existing note. In a test vault with MCP enabled, check `pdf_to_markdown`
with its opt-in off and on, and with excluded source and destination paths.

The literature suites (`npm test -- literature`) exercise Boolean grouping,
provider wire requests, PubMed XML parsing, OpenAlex abstract reconstruction,
identifier matching, conflicting provenance, paging, retries, partial failures,
stale responses, cache bounds and the external URL action. Synthetic API examples
live in `tests/fixtures/literature`. The XML DOM implementation is a development
dependency only; production uses the platform's inert `DOMParser`.

`npm run eval -- literature` is a separate live PubMed/OpenAlex smoke test. It
does not call a model or write a vault. Optional environment variables are
`SGB_LITERATURE_EMAIL`, `SGB_PUBMED_API_KEY` and `SGB_OPENALEX_API_KEY`.

For the literature UI acceptance check, build and run
`node scripts/make-literature-test-vault.mjs /tmp/sgb-literature-acceptance`.
The target must be new or empty. Follow `Start.md` in the generated vault and
compare note bytes, persisted graph records, hashes and import metadata after
startup settles versus after searching and opening a publication. Obsidian can
update its workspace state and the graph can save layout positions separately;
neither is literature note/graph mutation. Check ordinary graphs and the
existing imported-graph fixture, empty results, one failing source, missing
abstracts and a second search started before the first finishes.

Run `npm test`, `npm run build` and `npm run lint` before releasing. The release
metadata must agree across `package.json`, `package-lock.json`, `manifest.json`,
`versions.json` and the first changelog section. Every pushed tag publishes
through the workflow.
Release CI runs lint as well as build and tests. Lint uses the official Obsidian
rule-only recommended and type-checked presets, checks APIs against
`manifest.json`'s `minAppVersion`, and rejects warnings. When updating the ESLint
plugin, use `ruleConfigs` for these rule objects; `configs.recommended` is a flat
configuration array and does not expose a `.rules` property.
If an existing release tag is updated for a same-version review fix, the workflow
validates and attests the new build before replacing its three release files.

The 0.10.2 UI check in Obsidian 1.15.1 on macOS verified direct entry with
Enter, graph path suggestions with **Add AND condition**, and moving a selected
OR alternative to its own AND group. Both previews updated before **Search**.
After changing `Uncertainty sampling` to `Active learning` and searching again,
PubMed reported 22 records and displayed the first 20. OpenAlex received the
revised query and returned HTTP 429 on the search and retry. The first
**Find more literature…** click after an Obsidian restart also populated the
restored tab with the current graph origin. See the
[worked example](LITERATURE_SEARCH.md#add-a-required-concept).

The 0.10.0 acceptance run on November 11, 2026 passed all 48 suites, production
build and lint, and live PubMed/OpenAlex retrieval without keys. In Obsidian
1.15.0 on macOS, both inspector traversal and the two-step path action retained
`Simulation —provides→ Feedback ←uses— Deliberate practice`. An edited query
returned 20 records per source; an outside-vault publication displayed both
abstract versions and opened its PMC page in the system browser. Before/after
hashes and data comparisons confirmed all four fixture notes, persisted graph,
hashes, imports, resolution cache and embedding metadata were unchanged. Mobile
and other desktop platforms still need their own native acceptance run.

`docs/TESTING-0.6.0.md` is the step-by-step check written for 0.6.0, the first
release that wrote into notes. It uses a generated test vault:

```bash
npm run build
node scripts/make-test-vault.mjs ~/sgb-test-vault           # 120 notes, 520 entities
node scripts/make-test-vault.mjs ~/sgb-large 400 1600       # ~2,000 nodes, for graph view speed
cp main.js manifest.json styles.css ~/sgb-test-vault/.obsidian/plugins/simple-graph-builder/
```

Pushing a tag runs the release workflow, which publishes to every user. Push a
tag only after the checks pass.
