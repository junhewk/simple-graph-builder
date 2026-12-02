# 0.12.3 acceptance report

Checked on December 2, 2026 in Obsidian 1.15.1 on macOS, with a production
build, no provider keys, embeddings off and entity-note write-back on. The
disposable vaults were built through the real local MCP socket. No release tag,
push or publication was performed.
The final `main.js`, `manifest.json` and `styles.css` were compared byte for byte
with the files loaded for the native checks below. Their SHA-256 hashes are in
the [verification data](fixtures/0.12.3/native-verification.json).

## Automated checks

- `npm test`: all 59 suites passed.
- `npm run build`: typecheck and production bundle passed.
- `npm run lint`: passed with zero warnings.
- `git diff --check`: passed.

`relationship-passage` includes all five reported Korean/English examples and
asserts the full text, exact start/end offsets and source round-trip. The
relationship-review suite checks the Korean decimal passage through a review
candidate with frontmatter, including the editor's full-note offsets.
`layout-incremental` starts from a 750 × 500 px map, adds six coincident nodes,
and checks fixed coordinates, bounded extent and newcomer clearance both after
spacing alone and through the synchronous force fallback. It also covers a
batch larger than the original graph, disconnected newcomers and saved positions.
Merge tests cover persisted refusal reasons and one notice for concurrent clicks.

## Native review and sidebar

The base fixture contains six entities and two source-note nodes. A second MCP
batch adds six entities and two source notes, yielding 16 nodes and 25 edges.

| Check | Observed result |
|---|---|
| Korean decimal passage | The full sentence, including `18.6%` and `16.3%`, is highlighted. The editor selects exactly the same sentence. |
| English odds ratio and CI | The whole `Smoking was associated… (OR 1.32, 95% CI 1.10-1.58).` sentence is highlighted. |
| English percentages | The whole sentence containing `21.3% vs 16.3%` is highlighted. |
| Prefix before a decimal | The highlighted sentence starts at `In 2023, 21.3%`, preserving its prefix. |
| Abbreviation | The full `Smoking (e.g. daily use)…` sentence is highlighted. |
| Source progress | Initially `Source 1 of 1`; after applying a correction, `All sources reviewed`. The inspector shows the corrected verb. |
| Source tab reuse | Two **Open note at passage** actions leave one Markdown tab for the Korean note, with the same exact selection each time. |
| Merge and Undo | `T2DM` merges into `Type 2 diabetes`; Undo restores all entity-note bytes. Maximum coordinate difference is 0.039 px, within the saved file's one-decimal precision. |
| Conflicting note edit | After a second merge and an edit to the survivor's note, double-clicking Undo gives one refusal notice, preserves the edit and removes Undo from the inspector and its command availability. |
| App reload | The refusal reason and hidden Undo state survive a full Obsidian reload. The compact saved layout remains in place. |
| Sidebar bottom | At maximum inspector scroll, the last source row ends at y=755.14; the status bar starts at y=773. Bottom padding is 36 px. |
| Fit view after reload | The main-tab graph fits at zoom 0.546 with visible nodes. |

Native measurements and exact highlighted/selected strings are saved in
[native-verification.json](fixtures/0.12.3/native-verification.json).

## Where the layout grew

The 0.12.2 production bundle was checked in a separate disposable vault. Both
versions used the same eight-node starting coordinates and the same six-entity
MCP batch. These are node-centre extents in graph coordinates, independent of
the viewport zoom.

| Stage | 0.12.2 | 0.12.3 |
|---|---:|---:|
| Initial map | 450.14 × 135.42 | 450.14 × 135.42 |
| After `submit_extraction`, before graph refresh | 450.14 × 135.42 | 450.14 × 135.42 |
| Worker finished, before spacing | 450.14 × 269.12 | 450.14 × 269.12 |
| After spacing | **1,920.89 × 1,031.12** | **450.14 × 403.43** |
| After merge and Undo | 1,920.90 × 1,031.10 | 450.14 × 403.43 |

The expansion happens in the post-worker spacing pass. `finishLive()` previously
lost the worker's fixed-node set, so `refineLayout()` globally prescaled,
relaxed and repacked the graph. Merge and Undo reused that already expanded map.
The trace did not show extraction or merge itself rescaling coordinates.

The fix carries fixed nodes through spacing and fallback forces, skips global
prescale/component packing for newcomer runs, and resolves overlaps by moving
only newcomers. It preserves fixed coordinates when separating coincident
nodes and when reading FA2's Float32 matrices. Any existing positions anchor a
batch, including when newcomers outnumber them. A refresh also retains current
on-screen positions and cancels older spacing work.

In the updated native run, **zero original nodes moved** during the six-entity
addition. Some extra extent is needed for the new nodes. After save and reload,
the extent is 450.2 × 403.4 px, reflecting the file's one-decimal rounding.
Full stage traces, including individual coordinates, are in
[layout-comparison.json](fixtures/0.12.3/layout-comparison.json).

## Screenshots

| Evidence | Screenshot |
|---|---|
| Full Korean decimal highlight | [Review](screenshots/0.12.3/korean-decimal-review.png) |
| Exact source selection | [Editor](screenshots/0.12.3/korean-decimal-selection.png) |
| Completion wording | [All sources reviewed](screenshots/0.12.3/review-complete.png) |
| Last row clear of status bar | [Sidebar](screenshots/0.12.3/sidebar-bottom-clearance.png) |
| Compact fitted map after reload | [Main tab](screenshots/0.12.3/main-fit-after-reload.png) |

## Reproduce

```bash
npm run build
node scripts/make-graph-review-test-vault.mjs /tmp/sgb-review-new
# Open the generated vault in Obsidian and enable its local plugin.
node scripts/seed-graph-review-via-mcp.mjs /tmp/sgb-review-new
# Open the graph, let it settle and record graph-layout.json.
node scripts/seed-graph-review-via-mcp.mjs /tmp/sgb-review-new --decimals
# Refresh the graph; compare positions after settling, merge, Undo and reload.
```

Use a new or empty destination. `Start.md` lists the review, tab reuse, merge
conflict and sidebar checks. The seed script writes a separate MCP trace for
each phase to `/tmp`, named after the fixture vault.

This run covered macOS light mode with small synthetic graphs. Mobile, other
desktop platforms, large-vault performance, live model review and real PDF page
navigation were not rerun. Worker failures were covered by the headless fallback
test; the native comparison used a working browser worker.
