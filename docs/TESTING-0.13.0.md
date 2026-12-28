# Dreaming tests for 0.13.0

Run on macOS on December 27 and 28, 2026, with the plugin's own code outside
Obsidian, on copies of a graph built before 0.11.0 from 103 public web articles
in Korean and English. A separate model, Claude Sonnet 5.6, judged relationships,
corrections and claims against the articles. Its judgments vary a little from run
to run, so take the numbers as estimates.

## Replacing old results

| | Relationships | Supported by the article | Not supported | Correct old ones still there |
|---|---|---|---|---|
| Before | 2,494 | 47% | 25% | |
| GPT Terra, in the background | 4,513 | 91% | 1% | 70% |
| GPT Sol, in the background | 7,161 | 97% | 0.1% | 79% |
| Claude Sonnet, in conversations | 1,039 (40 articles) | 86% | 2% | 50% |

The remainder is loosely worded. The rows for Terra and Sol come from a build
before the last change, which cuts long text without blank lines. With it, Terra
found 5,034 relationships. Of 510 sampled from the 13 articles this affects, 88%
were supported and 1.6% were not.

Some correct old relationships are lost, more of them in a conversation than in the
background. **Undo dreaming** brings back the old graph.

## Comparing notes and correcting

| | Claims right | Corrections: better | Equal | Worse |
|---|---|---|---|---|
| Terra | 85 of 89 | 119 | 47 | 15 |
| Sol | 184 of 186 | 186 | 136 | 25 |

- Terra and Sol each found all three conflicts and all three changes planted in
  test notes, and claimed nothing about two unrelated pairs.
- Names in two languages, such as 오픈AI and OpenAI, were merged. A model judges
  each pair, so a wrong merge is possible.

## Stopping, limits and undo

- A run killed at 46 notes, and one that met a simulated plan limit, continued and
  finished.
- Undo restored the entities, relationships and corrections exactly for Terra and
  Sol. Corrections made by the user before and during a run stayed.
- One Claude conversation did every step for 30 articles, and six shared 103. None
  stopped early. When several work at once, some answers near the end are refused
  because another conversation finished the note first.
- The final build also finished dreaming in a personal vault in Obsidian.

## Not tested

- Windows and Linux.
- How far the limits of a ChatGPT Plus plan go. The tests used a larger plan. The
  pause at 50% was tested with a simulated limit.
