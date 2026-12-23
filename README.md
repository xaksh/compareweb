# CompareWeb

Live at **https://compare.aksh.me**

A modern, lightweight diff / merge / folder-compare tool that runs entirely in
the browser. No backend, no uploads — files never leave your machine.

## Features

- **Text compare** — side-by-side or unified view, synchronized scrolling,
  line numbers, word-level highlighting on changed lines, syntax highlighting.
- **Merge** — take any change block from one side into the other, then download.
- **Folders** — compare two directories, hash-matched with SHA-256, filter by
  status, click a file to diff it. ZIP/JAR/WAR/EAR (incl. ZIP64), TAR (plain, gz, xz, zst,
  bz2), 7z, RAR, .deb, standalone .gz/.xz/.zst/.bz2 and nested archives,
  including archives inside picked
  folders, can be opened as folders (read-only, in the browser), and files can
  be saved out of a folder or archive. Archives up to 512 MB open by default. Bigger ones (up to
  2 GB) can be opened after a warning, when the device reports enough memory; otherwise
  CompareWeb suggests unpacking and comparing the folders. Decompression bombs (overlapping
  ZIP entries, or data that expands far more than real files do) are refused. Decoders for xz, zstd, 7z and RAR are
  only downloaded when such an archive is opened. Moved/renamed files are detected by
  identical contents. Files are only read
  when needed (different sizes are detected without reading; optional quick
  mode trusts size + modified date).
- **Options** — ignore whitespace / case / blank lines, context filtering,
  row dimming by search, change navigation (`Alt+↑` / `Alt+↓`), unified patch export.
- Dark/light themes, session restore, sample inputs.

## Run with Docker (recommended — host stays untouched)

```sh
docker compose up -d --build   # http://localhost:8080
docker compose down
```

Override the port: `COMPAREWEB_PORT=9000 docker compose up -d`

## Development (optional, host)

```sh
npm ci
npm run dev        # http://localhost:5173
npm test           # diff-engine unit tests
npm run build
```

## Layout

| Path | Purpose |
| --- | --- |
| `src/lib/diff.ts` | Myers line diff (`diff` package), word-level pairing, options, patch export, hashing |
| `src/lib/highlight.ts` | highlight.js (common languages only) with a line cache |
| `src/components/DiffTable.tsx` | Split/unified rendering, sync scroll, change navigation |
| `src/components/FolderCompare.tsx` | Directory loading, SHA-256 comparison, status table |
| `src/App.tsx` | Modes, toolbar, merge actions, persistence |

## Notes

- Multi-line syntax constructs (block comments, template strings) are
  highlighted per line — an accepted trade-off for a lightweight client.
- Files up to 2 MB are content-hashed; larger/binary files are listed by size.

## Feedback

Feature ideas and bug reports are welcome: [open an issue](https://github.com/xaksh/compareweb/issues/new/choose).

## License

MIT, see [LICENSE](LICENSE).
