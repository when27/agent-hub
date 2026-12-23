# Looking inside other files

A text tool shows you nothing useful when you open an archive, a database or a game file. `inspect_file` (for agents)
and `agent-hub inspect FILE [ENTRY]` (for you) show you what is inside one: facts, a list of its content, and notes.

```powershell
agent-hub inspect notes.docx
agent-hub inspect save.sqlite players --limit 20
agent-hub inspect mod.pk3 maps/e1m1.txt
agent-hub inspect outer.zip "inner.zip!readme.txt"
```

| Kind | Files |
| --- | --- |
| Archives | ZIP and formats built on it (`.jar`, `.apk`, `.nupkg`, `.vsix`, `.whl`, `.pk3`, `.xpi`, ...), tar, gzip |
| Documents | Word, Excel and PowerPoint (`.docx`, `.xlsx`, `.pptx`), PDF, Jupyter notebooks |
| Data | SQLite, CSV and TSV, JSON Lines, INI and similar settings files |
| Programs | Windows PE, ELF, WebAssembly |
| Media | PNG, JPEG, GIF, BMP, WebP, ICO, TGA, PSD, WAV, Ogg, FLAC, MP3, MIDI, fonts |
| Game files | Unreal packages and PAK, Unity bundles, Godot PCK, Valve VPK, Quake PAK, Doom WAD, Bethesda BSA and BA2, DDS textures, binary glTF |

`ENTRY` is a file inside an archive or a table of a database. The hub unpacks it in memory only, up to a size limit,
and shows it as text or inspects it in turn.

- It only reads. It never writes a file, starts a program, or runs a macro or a script.
- An agent can inspect files in its project folder only. Folders and files that may hold sign-ins or keys are refused,
  as for the search tools, including inside an archive.
- Encrypted content is named, not opened. Proprietary formats change: Unreal and Unity files show their header,
  tables and names, not the objects in them. A PDF shows facts such as the version and page count, not the text of
  its pages.
- The tool is on for main chats. Helpers get it when `helperTools` names `inspect_file` or is `"all"`.
- A [plugin](plugins.md#a-file-format-as-data) can describe more formats without code.

## Writing a parser

Parsers for the hub itself live in `src/file-inspect/documents/` and `src/file-inspect/game/`, and are listed in
`src/file-inspect/index.js`. A parser is a plain object:
```js
export const vpkParser = {
  id: "vpk",                       // lowercase letters, digits and dashes
  title: "Valve VPK archive",
  extensions: [".vpk"],            // lowercase, with the dot; [] when only the content decides
  matches(reader, name) {},        // true when this file has the format; must not throw
  inspect(reader, options) {},     // the report below; throws FormatError for a damaged file
  openEntry(reader, entryName) {}, // archives only, see below
};
```

`options` is `{ name, offset, limit }`: the file name without its folder, the first row to list, and how many rows.
The numbers are already checked to be whole numbers, and `limit` is at most 200.

`inspect` returns a report. It is plain data, and the caller cuts, cleans and prints it:

```js
{
  facts: [["Version", "2"], ["Files", "1204"]],   // short label and value, at most 40
  lists: [{ heading: "Files", total: 1204, rows: ["maps/e1m1.bsp  1.2 MB"] }],  // rows from offset, at most limit
  notes: ["The index is encrypted, so the names cannot be read."],
}
```

`openEntry` returns `{ reader }` for the content of one file in the archive. If the file cannot be read, it throws a
`FormatError` that says why: the file is missing, encrypted, uses an unknown compression, or is too large. Unpacked
content is at most `MAX_ENTRY_BYTES`.

Rules:

- `reader` comes from `reader.js`. Every read goes through it: no `fs`, no network, no child process, no temporary
  file.
- The input is not trusted. Check counts and sizes against `reader.size` before a loop or an allocation, and stop at
  a limit of your own (`MAX_ENTRIES`) with a note. A damaged file gives a `FormatError`, never a `TypeError`,
  `RangeError` or a hang.
- Never put file content into an error message.
- `matches` looks at the content first. The extension only decides for formats without a signature.
