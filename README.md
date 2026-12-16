# Source Citations for Obsidian

Cite files from your vault with a short `@path` syntax. Citations become small, gray, numbered (or author-date) references; hovering shows a preview, clicking opens the file, and a reference list is added at the end of the note.

```md
Graph RAG builds on knowledge graphs @01-Sources/Papers/2504.07028v1.pdf and
is covered in depth in @01-Sources/Books/Speech and Language Processing.pdf[p. 15].
```

| Style | In text | Reference list |
| --- | --- | --- |
| Numbered (simple) | `1`, `2 p 15` | order of first use |
| IEEE | `[1]`, `[2, p. 15]` | order of first use |
| Vancouver | `(1)`, `(2, p. 15)` | order of first use |
| APA 7 | `(Author, 2025, p. 15)` | alphabetical |
| Harvard | `(Author 2025, p. 15)` | alphabetical |
| Chicago (author-date) | `(Author 2025, 15)` | alphabetical |
| MLA 9 | `(Author 15)` | alphabetical ("Works Cited") |

## Features

- `@path/to/file.pdf` and `@path/to/file.pdf[p. 15]` (paths may contain spaces; the path must end in a known file extension such as pdf, md, epub, png, ...).
- Numbers are per note, in order of first appearance; the same source keeps its number.
- Click opens the file (PDFs jump to the cited page). Ctrl/Cmd-click or middle-click opens a new tab.
- Hover shows a preview via the core **Page Preview** plugin.
- Reference list at the end of the note in reading mode and live preview (it is not written into the file).
- Typing `@` suggests files (restricted to a configurable folder).
- Works in reading mode and live preview. In live preview the raw text is shown while the cursor is on a citation.
- Code blocks, inline code and frontmatter are ignored.

## Where does the metadata come from?

Author-date styles and the formatted reference lists need author, year, title, etc. The plugin looks, in this order, at

1. the source file itself, if it is a Markdown note,
2. notes that link the source from a frontmatter property named `source`, `file`, `pdf`, `attachment`, ...,
3. notes in the *literature notes folder* (default `02-Literature`) that link the source anywhere in their body,

and reads these properties from the best matching note:

`author` / `authors`, `year` (or `published`, `issued`), `title`, `journal` / `container` / `booktitle`, `publisher`, `volume`, `issue`, `pages`, `doi`, `url`, `edition`.

If a property is missing, the plugin falls back to a note name of the form `Title (Author 2025)`, the first `# heading`, and finally the file name. The generic `date` property is intentionally **not** used as publication year, because it is usually the note's creation date.

## Installation

Manual: copy `main.js`, `manifest.json` and `styles.css` from the latest release into `<vault>/.obsidian/plugins/source-citations/` and enable the plugin. With BRAT: add `DoerRi/obsidian-source-citations`.

## Limitations

- `@...` citations are not real links, so they do not appear in backlinks or the graph view.
- Only parenthetical citations are supported (no narrative "Author (2025)" form).
- Author-date entries are not disambiguated (`2025a`, `2025b`).
- Names are parsed heuristically (`Last, First` or `First Last`); particles like "van der" are not handled.

## License

MIT
