# 0.12.4 acceptance report

Checked on December 2, 2026 in Obsidian 1.15.1 on macOS 15.8.3, light mode,
with production builds, no provider keys, embeddings off and entity-note
write-back on. The disposable Korean/English vault was built through the real
local MCP socket. The window was 1440 × 900 CSS px; the default 300 px right
sidebar leaves a 276 × 816 px canvas. The main-tab canvas was 772 × 778 px.
Screenshots are captured at the display's 2× pixel density.

The final `main.js`, `manifest.json` and `styles.css` match the installed files
byte for byte. SHA-256 hashes, exact positions, cameras, render timings and
counts are in [native-verification.json](fixtures/0.12.4/native-verification.json).
The final build was rechecked for expanded inspector state, manual refresh,
startup visibility and full process restart. No tag, push or publication was
performed.

## Automated checks

- `npm test`: all **62 suites** passed.
- `npm run build`: typecheck and production bundle passed.
- `npm run lint`: passed with zero warnings.
- `git diff --check`: passed.

New coverage:

- `graph-refresh`: one trailing redraw for a burst; merge/path picking and
  nested modal barriers; modal-to-pick handoff; a signal arriving during a
  queued resume; closed-view cancellation; real extraction, MCP, removal and
  clear notifications. The headless Cytoscape redraw retains exact positions,
  camera, node/edge selection, path, trail, search and inspector scroll. The
  actual plugin startup callback repairs notes before releasing the initial
  render barrier. Hiding notes still keeps them in the cache.
- `graph-framing`: the minimum graph strip, minimal pan, 1-hop bounds and
  prioritising the selected node when its neighbourhood cannot fit at the
  existing zoom. The view applies pan without zoom or coordinate changes,
  respects reduced motion and leaves wide panes alone.
- `graph-inspector`: expanded descriptions, note mentions and relationship
  sources retain their identity when rows are inserted. Collapse/expand and
  edge inspectors also retain their state.

The existing incremental layout, relationship correction, merge/Undo,
extraction, persistence and release-note suites also passed.

## Native refresh and startup

The base fixture starts with eight nodes; the decimal batch brings it to 16.
Review/merge checks use the 23-node fixture. Repeated six-entity batches extend
the stress check to 44 nodes, including eight NOTE nodes. Each addition batch
below contains six new entities and one source note. The submitted payloads
and synthetic note texts are in [extractions.json](fixtures/0.12.4/extractions.json).

| Check | Observed result |
|---|---|
| Automatic MCP update | 30 → 37 nodes in one redraw, **568.3 ms** after the change signal. No command was run. |
| Existing positions | All 30 existing nodes moved **0 px** through newcomer layout and spacing. |
| Exploration state | Zoom `0.3560335661479702`, pan `(137.12085518959967, 455.6747426306474)`, selected `치아우식증`, the preceding `Type 2 diabetes` trail step, search `치아` and inspector scroll `120` stayed exact. |
| Second batch during merge picking | The cache reached 44 while the view stayed at 37, with **zero redraws** beyond the debounce interval. Escape released exactly one refresh; all 37 existing positions and the camera stayed exact. |
| Review dialog | An MCP submission and a saved correction caused zero redraws while the dialog was open. **Done** released one redraw. The corrected selected edge and inspector updated together. |
| Expanded inspector | A further real MCP submission retained the open description and supporting-source section, camera, selection, trail, Korean search and scroll position. |
| Manual command | **Open graph view** still rendered once and retained selection, camera, scroll and expanded description. |
| First restored render | Instrumenting each leaf's first `renderGraph()` showed **44/44 nodes and 8/8 NOTE nodes**. Each leaf rendered once; there was no entity-only canvas. |
| Notes hidden on startup | With `graphShowNotes: false`, both first renders showed **36 entities and zero NOTE nodes**; the cache still held 44 nodes. |
| Full Obsidian process restart | Both restored leaves showed **44 nodes, including eight NOTE nodes**. Coordinates matched the saved pre-restart frame exactly. The refused Undo stayed unavailable. |

The initial render waits for note repair without making `onOpen()` block
workspace restoration. Views opened after startup still finish rendering before
`setViewState()` returns, including **Open graph in a main tab**.

## Native sidebar and main tab

A trusted canvas mouse click selected `치아우식증` with **26 relationship rows**.
It began at rendered y=480, where the inspector would cover it.

| Measurement | Result |
|---|---:|
| Search bottom, in canvas coordinates | 36 px |
| Inspector top, in canvas coordinates | 394.41 px |
| Uncovered graph strip | **358.41 px**, exceeding both 40% of the canvas (326.4 px) and 200 px |
| Selected node after pan | y=**370.89 px**, above the inspector |
| Zoom before and after selection | **0.37581320871174634**, unchanged |
| Inspector cap | 445.59 px |
| Inspector scrolling body | 407 px viewport; 2,225 px content |
| Last source row bottom at maximum scroll | y=**854.66 px** |
| Status bar top | y=**873 px**, leaving 18.34 px clearance |
| Sidebar body bottom padding | **36 px** |

The 1-hop check also retained zoom and kept the selection in the uncovered
strip. A neighbourhood too large to fit at that zoom gives the selected node
priority. The main-tab check retained zoom `0.5729331427290245` and its pan
exactly when another canvas node was selected; its inspector kept the existing
wide-pane placement.

Node-centre extents exclude label sizes and selection borders:

| Stage after the last batch settled | Width × height |
|---|---:|
| After deferred refresh | 596.272 × 537.660 px |
| Before sidebar selection | 596.272 × 537.660 px |
| Main-tab selection | 596.272 × 537.660 px |
| After save and restart | 596.3 × 537.7 px |

Sidebar and main-tab positions matched exactly. Disk persistence retains the
existing one-decimal format: its largest two-axis rounding difference was
0.062 px. A subsequent full process restart from that saved frame moved nodes
0 px. Newcomers need some additional extent; selecting, opening the inspector,
refreshing the existing frame and restarting do not rescale or repack it.

## Native review, merge and Undo regression

- Corrected `Type 2 diabetes causes Exercise` to `benefits from`. The modal
  retained **All sources reviewed**, and the selected relationship inspector
  updated on close with **Undo correction**. Undo restored the original verb.
- Searched for the merge target, compared `T2DM` with `Type 2 diabetes` and
  confirmed. Picking ended and the survivor's inspector offered Undo.
- Undo restored **all 18 entity-note files byte for byte** and every coordinate
  exactly. A second merge used canvas picking successfully.
- A later extraction using the merged `T2DM` alias touched the survivor.
  Double-clicking Undo produced **one** refusal notice, preserved the later
  extraction and removed Undo from both inspector and command availability.
  The refusal remained after full process restart.

## Screenshots

| Evidence | Screenshot |
|---|---|
| Korean selection above the capped inspector | [Sidebar selection](screenshots/0.12.4/sidebar-selection.png) |
| Last row clear of the status bar | [Sidebar bottom](screenshots/0.12.4/sidebar-last-row.png) |
| Existing main-tab selection behaviour | [Main tab](screenshots/0.12.4/main-tab-selection.png) |

## Reproduce

```bash
npm run build
node scripts/make-graph-review-test-vault.mjs /private/tmp/sgb-0124-check
# Open that vault in Obsidian and enable its local plugin.
node scripts/seed-graph-review-via-mcp.mjs /private/tmp/sgb-0124-check
# Open the graph, wait for layout to settle, select a node and record its state.
node scripts/seed-graph-review-via-mcp.mjs /private/tmp/sgb-0124-check --decimals
# Watch the automatic redraw without running Open graph view.
```

Use a new or empty destination. For each further batch in
[extractions.json](fixtures/0.12.4/extractions.json), create its note from
`sourceText`, call `get_extraction_task` for the current hash and submit its
entities and relationships through `submit_extraction`. Repeat while merge
picking, path picking and review/merge dialogs are active. Compare positions,
camera, search, trail, expanded source details and inspector scroll before and
after release. Restart with the leaf restored, then repeat with notes hidden.

This run covers macOS light mode and small synthetic graphs. Other desktop
platforms, mobile, large-vault performance and live provider review were not
rerun. Worker failure remains covered by the incremental fallback suite.
