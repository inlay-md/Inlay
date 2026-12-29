# Changelog

What changed for people who use Inlay, newest first. Versions follow semantic versioning from 1.0; betas are 0.9.x. Engineering detail is in the commit history and `docs/DECISIONS.md`.

## Unreleased

Nothing has been released yet. On `main`:

### Added
- Read view that renders Markdown with embedded HTML, SVG, CSS and JavaScript at page level, isolated from native code, with `fetch`, XHR and WebSocket blocked unless the network is allowed for the document.
- Bundled copies of Chart.js, ECharts, D3, Mermaid and KaTeX, used in place of their CDN URLs so documents render offline.
- GitHub Flavored Markdown, front matter, KaTeX math, Mermaid diagrams, syntax highlighting, local images, light and dark appearance.
- Source mode (CodeMirror 6) and Split mode with source-to-read scroll sync.
- WYSIWYG editing with raw islands that keep HTML, front matter and comments byte for byte and can be edited in place.
- Saving that leaves untouched bytes untouched, line endings and BOM included; autosave, Versions, Duplicate, Rename, Move To and Revert.
- HTML inside a quote or a list item is a card in place, and pictures beside the document show in WYSIWYG.
- A banner instead of an overwrite when the file changes on disk during editing.
- A new document opens ready to type.
- When a save from WYSIWYG could not be confirmed, Inlay says so and shows the text that was written in Source.
- Downloaded (quarantined) files open with scripts off until trusted. Trust is for the text you looked at: Inlay asks again when an older version is restored, and when another program changes the file and it still has the mark of a download. Many programs remove that mark when they save; the file then counts as your own. When the editor stops right after you choose Trust, before it has told Inlay what you were looking at, Inlay asks again too. Trust turns on scripts only; the network stays a choice of its own.

### Fixed
- Edits made after the first autosave reach the disk.
- Quitting right after typing keeps the last words.
- When something that is no ordinary file, such as a pipe, takes the place of an open document's file, the app goes on and the document keeps its text.
- Deleting a block no longer merges the blocks around it, and editing a cell leaves the other rows of the table as they were written, unless the columns have to be lined up again.
- Text typed in Source, in a code block or in the source of a card while the editor scrolls keeps its order.
- An edit in WYSIWYG no longer rewrites other markup in the same paragraph, list, quote or heading, such as `&nbsp;`, `2 * 3` or an embedded tag with a colon in its name.
- A drawing (`<svg>`) that stands by itself is shown whole, also when its title begins a line or there are blank lines in it, and in WYSIWYG it is one card with a preview instead of a chip for every tag.
- A formula no longer paints over the text around it, and no longer takes clicks meant for that text.
- Typing while a control inside the preview of a card has the focus no longer changes the text around the card.
- A picture that does not load shows its alternative text in the preview of a card.
- HTML or XML with tags nested more than 500 deep is shown without colours where it is edited as source, and typing or pasting there loses nothing.

### Known problems
- A script in a trusted document can send data out through image URLs and can open the browser without a click.
- Quick Look, export, print, preferences and find outside Source mode are not built.

See `docs/ARCHITECTURE.md` section 6 for the full list and `docs/PLAN.md` for the order of fixes.
