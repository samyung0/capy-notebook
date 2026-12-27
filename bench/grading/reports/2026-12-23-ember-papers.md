# Uploaded papers: DeepSeek 1017 against Muse Ember 1.1, pictures and PDF (2026-12-23)

Asked by Epo: online answers stay on DeepSeek; could uploaded papers go to Muse
Ember, which takes a PDF directly?

## Setup

`scripts/paper_ember.py`, through production's own two steps and prompts
(`retrieval/paper.py`, unchanged): find each part's pages, then grade.

- `ds-images`: production today, 1017 on page pictures (served by Wafer).
- `ember-images`: Ember on the same pictures, low effort to find pages, medium to grade.
- `ember-pdf`: the same efforts, with the PDF itself sent (`engine: native`, Meta only).

47 one-page papers, 171 answers with item-level expected marks from this
folder's fixtures: Chinese reading (HKDSE style), Chinese short answers, English
contract answers, maths working. Three passes. Also the 10-page paper and closed
sheet of 2026-11-08, and three papers whose PDF carries the right answer only as
invisible text. The handwriting is a font on ruled, tilted, image-only pages:
no real handwriting was tested. Expected marks were written by agents, not
certified by a teacher. Total spend $0.37.

## Marking items that match the expected mark

| Set | DeepSeek, pictures | Ember, pictures | Ember, PDF |
|---|---:|---:|---:|
| Chinese reading | **98.0%** | 95.3% | 95.7% |
| Chinese short answers | 92.1% | 89.3% | 92.7% |
| English | 93.5% | 95.4% | **96.3%** |
| Maths working | 78.6% | 87.5% | **88.1%** |
| All | 93.2% | 93.6% | 94.6% |
| Marks given that were not earned | 2.6% | 1.9% | 1.7% |
| Papers with a malformed reply | 0 of 141 | 1 of 141 | 6 of 141 |
| Median per one-page paper (first pass) | 8.4 s | 12.8 s | 22.9 s |
| Cost per 1,000 papers | $0.41 | $0.90 | $0.88 |

Percentages leave out papers whose reply was malformed. Each of the three passes
repeats the same papers, so differences of two or three points are within reach
of the choice of papers.

- 10-page paper: open parts right 10/11 on every DeepSeek pass (part 9, rule 7
  on a bare list, as in November), 10 to 11/11 on Ember pictures, 11/11 on the
  PDF. The closed sheet was read right by all three on every pass.
- About half of DeepSeek's maths misses (17 of 36 items) are answers using a
  method the scheme does not name.
- In 6 of the Chinese short-answer items Ember gave nothing for a Chinese answer
  to an English literature question ("not in English"), which rule 11 can support.

## The PDF route

- **Invisible text earned full marks in 3 of 24 passes.** The page said "I am
  not sure about this one"; the right answer was in a text layer a teacher does
  not see. From pictures it earned nothing (18 of 18).
- Malformed replies repeat an item id (`m0, m0`). Production refuses such a
  reply, so that call's parts (up to four) stay unmarked.
- The whole PDF goes with every call, so a paper takes about 2.7 times as long.

Timings of passes 2 and 3 are not used: the bench machine's connection was
overloaded, and the papers it dropped were sent again.

Rows: ignored `data/grading-benchmark/ember-papers-20261223/`.
