# 0.12.2 acceptance report

Acceptance recorded on 2026-12-02 before release publication.

## Changes

- Entity inspectors expose **Merge into…**. Targets can be picked on the canvas
  or searched by name/alias. Comparison shows names, types, descriptions, aliases,
  relation counts, clickable source notes, a movement/combination preview, type
  warnings and **Swap survivor** before confirmation.
- Manual merges preserve source names/aliases, source notes, every distinct
  relationship evidence entry, corrections and imported provenance. Merge-created
  self-loops stay in the graph with their evidence. Incoming entity-note links,
  the survivor's note, derived note mentions, search, clusters and positions update.
- **Undo merge** is visible in the survivor's inspector and in the palette. Its
  journal survives reload, restores graph records and exact entity-note contents,
  and rejects later conflicting edits. A new merge replaces the previous journal.
- Compact keyboard-accessible **Review** actions are on relation rows and path
  steps. Selecting a canvas edge shows its relationship, endpoints and sources.
  Entity relationships appear before collapsed note mentions. The narrow inspector
  can use 65% of its pane; the search bar opens the selection in a main tab.
- The local passage locator uses names, aliases and detail, with case-insensitive
  NFC/NFD matching. It strips Markdown noise, highlights a likely sentence window,
  retains converted-note page headings/links and opens the source at its passage.
  Missing matches are explicit. Model controls are hidden without configuration.
- Correction and retraction refresh the inspector with a visible Undo. Multiple
  source reviews identify the current note and remaining uncorrected sources.
- The three supplemental palette commands are registered. Agent queries resolve
  merged aliases, extraction tasks suggest those names, and provider-free later
  extraction maps them to the survivor. Name-only duplicate suggestions are included.

## Automated checks

`npm test`: all 58 suites passed. The existing optional `medlit-real` snapshot
suite reports its usual skip without `MEDLIT_SNAPSHOT`; no live provider evaluation
was needed for these workflows. `npm run build`, `npm run lint` and
`git diff --check` passed. Version metadata agrees on **0.12.2** in package,
lockfile, manifest, versions and the first changelog section.

New/extended regression coverage:

- `tests/entity-merge.test.ts`: edge re-pointing, duplicate evidence union including
  distinct entries from one note, corrected support, alias and source-note union,
  imported provenance, existing and created self-loops, saved positions, derived
  mention restoration, persisted Undo, stale graph/note rejection, and exact entity
  note restoration with write-back enabled.
- The same suite drives the MCP registry for alias `search`, `get_entity`,
  `neighbors`, `find_path`, `get_extraction_task` and `submit_extraction`, primes
  search before merging, and verifies zero provider requests. A task containing
  more than 150 candidate names still prioritizes the latest survivor and aliases.
- `tests/relationship-passage.test.ts`: English detail ranking, Korean NFD body
  with NFC entity names, Markdown removal, original offsets, converted PDF page
  metadata, stored spans and no-match behavior.
- `tests/relationship-review.test.ts`: manual correction and retraction without
  model configuration, passage spans, re-reviewing a corrected edge and undoing
  both changes. Existing exclusion, stale-source and automatic-review checks pass.
- `tests/release-notes.test.ts`: the 0.12.2 workshop workflow announcement.

## Native Obsidian check

Used **Obsidian 1.15.1 on macOS**, in the isolated vault
`/tmp/sgb-0.12.2-acceptance` (macOS resolves it under `/private/tmp`). No provider
key was configured, embeddings and automatic analysis/review were off, and entity
note write-back was on. The user's regular vault was not used as test data.

The vault started with an empty graph. A script used the running plugin's real
local MCP socket for `notes_to_analyze`, `get_extraction_task` and
`submit_extraction`: five calls created six entities, five distinct entity
relationships, two source-note nodes and eight mention edges. The text is
synthetic; **T2DM / Type 2 diabetes** is the duplicate pair, and **Type 2 diabetes
causes Exercise** is deliberately wrong. The trace is available locally at
`/tmp/sgb-0.12.2-mcp-trace.json`.

Verified in the approximately **300 px right sidebar** and a main graph tab:

- Review opens directly from a compact inspector action. The actual supporting
  sentence appears beyond a long introduction, with its page heading and link.
- Applying `benefits from` refreshes the selected inspector; retracting removes
  only that source. Visible Undo restores the relationship in both cases.
- **Open note at passage** opens and scrolls the source, with the exact sentence
  selected. Korean entity search, relationship text and source navigation work.
- Canvas edge selection shows the relationship and its sources. A displayed path
  has its own functioning Review action.
- Canvas merge pick, search, Esc cancellation, comparison, source-note expansion,
  survivor swapping, confirmation and visible Undo work. Pick mode frames nodes
  outside the inspector automatically.
- The final merge preview counted two moving relations and one duplicate to
  combine. The merged relationship retained **all three evidence entries**,
  including the corrected contribution, and `T2DM` became an alias.
- Reloaded Obsidian and used **Undo last merge** from the palette. A filesystem
  comparison confirmed exact restoration of nodes, edges, evidence, aliases,
  corrections and resolution mappings, plus **all six entity notes byte for byte**.
  The complete in-memory graph returned to **8 nodes / 13 edges**, including
  derived mentions. Verification metadata is at
  `/tmp/sgb-0.12.2-native-verification.json`.
- The selected-entity review palette command opens a relationship chooser. A
  two-source relationship switches between the correct source notes and passages.
- Light and dark review highlighting and merge comparison were visually checked.

## Screenshots

| Surface | Screenshot |
| --- | --- |
| Sidebar relation actions | [Inspector](screenshots/0.12.2/sidebar-review.png) |
| Sidebar correction Undo | [Correction](screenshots/0.12.2/sidebar-correction-undo.png) |
| Sidebar canvas pick | [Pick](screenshots/0.12.2/sidebar-merge-pick.png) |
| Sidebar merge Undo | [Merge result](screenshots/0.12.2/sidebar-merge-undo.png) |
| Main inspector | [Inspector](screenshots/0.12.2/main-inspector.png) |
| Selected edge | [Edge review](screenshots/0.12.2/main-edge-review.png) |
| Displayed path | [Path review](screenshots/0.12.2/main-path-review.png) |
| Located passage, light | [Highlighted passage](screenshots/0.12.2/review-passage-light.png) |
| Located passage, dark | [Highlighted passage](screenshots/0.12.2/review-passage-dark.png) |
| Retraction Undo, dark | [Retraction result](screenshots/0.12.2/main-retract-undo-dark.png) |
| Correction Undo, dark | [Correction result](screenshots/0.12.2/main-correction-undo-dark.png) |
| Main canvas pick, dark | [Pick](screenshots/0.12.2/main-merge-pick-dark.png) |
| Search target, dark | [Search](screenshots/0.12.2/merge-search-dark.png) |
| Compare and confirm, dark | [Comparison](screenshots/0.12.2/merge-compare-dark.png) |
| Merge Undo, dark | [Merge result](screenshots/0.12.2/main-merge-undo-dark.png) |
| Multiple source notes | [Source 2 of 2](screenshots/0.12.2/review-multiple-sources.png) |
| Korean passage | [Korean review](screenshots/0.12.2/review-korean.png) |
| Exact source navigation | [Selected Korean sentence](screenshots/0.12.2/note-at-korean-passage.png) |

## Reproduce

```bash
npm run build
node scripts/make-graph-review-test-vault.mjs /tmp/sgb-review-new
# Open that folder as a vault in Obsidian and enable its local plugin.
node scripts/seed-graph-review-via-mcp.mjs /tmp/sgb-review-new
```

The first script refuses a nonempty destination. The second builds through MCP,
uses no model, and can be rerun to add evidence without duplicating the entities.
The fixture's `Start.md` contains the native check sequence.

## Limits and deliberate choices

- The passage locator is a heuristic reading aid. It uses up to three sentences
  in a window of at most 1,800 raw characters, does not cross headings/pages,
  and can miss distant paraphrases or pronoun-only passages. Review retains the
  existing 256 KB source-read limit. Missing or ineligible evidence never falls
  back to displaying an excluded note.
- The native PDF-style note is synthetic Markdown with page headings and links;
  it has no actual source PDF. Page extraction/link metadata is unit-tested and
  displayed natively; opening a real PDF at that page was not rerun here.
- Duplicate suggestions compare normalized names only. They do not establish
  that a broader and narrower concept are identical; comparison and confirmation
  are always required. Search lists up to 30 matches and suggestions up to eight.
- Undo covers the last merge. Later conflicting graph or entity-note edits must
  be resolved before it can restore that merge. It restores note contents and
  graph data, not filesystem timestamps or trash history.
- A taller inspector plus the main-tab action was chosen instead of adding a
  draggable resize handle. Existing opening preferences remain available.
- Native testing covered macOS light/dark and Korean content. Windows, Linux,
  mobile, very large notes and live provider review were not retested. No real
  source PDF was created or converted for this acceptance run.
