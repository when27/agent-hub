# Plugins

A plugin is a folder of yours that adds skills, roles, file formats and presets to Agent Hub. It holds text and JSON
only: **nothing in it is ever run**. A program does not belong in a plugin. Connect one through
[connections](automation.md#connections) or as an MCP server of the agent itself.

```powershell
agent-hub plugins new my-plugin          # a small working example to start from
agent-hub plugins check my-plugin
agent-hub plugins add my-plugin --enable
agent-hub plugins list
agent-hub plugins show example-plugin
agent-hub plugins disable example-plugin
```

`add` copies the folder to `local/plugins/` in the hub's folder. After you change your own copy, run
`plugins add FOLDER --replace --enable`. Restart the agent apps afterwards, because they read tools and roles at the
start.

**Read a plugin of someone else before you enable it.** It cannot run anything, but its skills and roles are
instructions that your agents follow. `plugins show` prints them. The hub remembers the exact content you enabled:
when a file in `local/plugins/` changes, the plugin adds nothing until you enable it again.

Harness Hub shows all of them on its **Plugins** page, next to the plugins of your agent apps. On its **Skills** page you can
change the texts of an enabled plugin, and it stays on. Skills that you add there are in a plugin with the id `my`. See
[Plugins, skills and tools](agents.md#plugins-skills-and-tools).

## plugin.json

Here is a small example of the file:

```json
{
  "version": 1,
  "id": "my-game",
  "title": "My game",
  "description": "Notes and formats of one game project.",
  "skills": ["map-notes"],
  "roles": [
    { "id": "map-reviewer", "title": "Map reviewer", "base": "auditor", "instructions": "Check maps for missing exits." }
  ],
  "parsers": ["save-game"],
  "presets": ["cheap"]
}
```

| Part | Files | How it appears |
| --- | --- | --- |
| `skills` | `skills/NAME/SKILL.md` and `description.txt` (up to 180 characters) | In the skill index as `my-game-map-notes` |
| `roles` | in `plugin.json` (up to 2,000 characters of instructions) | As `role: "my-game:map-reviewer"` for `ask_*` tools and `ask --role`. The rules of the `base` role apply: reader, planner, implementor, auditor, test-writer, merger or debloater |
| `parsers` | `parsers/NAME.json` | In `inspect_file` and `agent-hub inspect` |
| `presets` | `presets/NAME.json`, a [portable preset](pipeline.md) | As `template:my-game:cheap` for `presets import`, and on the Presets & Pipeline page |

A plugin cannot replace anything of the hub, give an agent more access, or change settings. Limits: 200 files, 2 MB,
folders four deep, no links, 50 skills, and 20 entries in each other part. Panels, the work queue, triggers and remotes
take the built-in roles only.

## A file format as data

`parsers/save-game.json` says where the values of a file are:

```json
{
  "version": 1,
  "id": "save-game",
  "title": "My game save file",
  "extensions": [".sav"],
  "endian": "little",
  "magic": [{ "offset": 0, "hex": "53415645" }],
  "fields": [
    { "type": "skip", "length": 4 },
    { "name": "Version", "type": "u16" },
    { "name": "Mode", "type": "u8", "values": { "0": "Story", "1": "Free" } },
    { "name": "Name length", "type": "u8", "hidden": true },
    { "name": "Player", "type": "text", "length": "Name length", "encoding": "utf8" },
    { "name": "Item count", "type": "u32" },
    {
      "name": "Items", "type": "list", "count": "Item count", "row": "{Item}  x{Amount}",
      "fields": [
        { "name": "Item", "type": "cstring", "maxLength": 64 },
        { "name": "Amount", "type": "u16" }
      ]
    }
  ]
}
```

| Type | Reads |
| --- | --- |
| `u8` … `u64`, `i8` … `i64`, `f32`, `f64` | A number. `format` can be `hex`, `size` or `time`, and `values` gives numbers a name |
| `text`, `cstring` | Text with a `length`, or text up to a zero byte. `encoding` can be `utf8`, `latin1` or `utf16le` |
| `bytes` | Up to 64 bytes, shown as hexadecimal |
| `skip`, `seek` | Moves on by `length` bytes, or to `offset` |
| `list` | The inner `fields`, repeated `count` times, one line each in the form of `row`. Up to three lists inside each other |

`length`, `offset` and `count` are numbers or the name of an earlier number field.
`"when": { "field": "Version", "is": 2 }` (or `atLeast`) reads a field only then. `hidden` reads a field without
showing it. A file that does not fit the description gives a clear error, and size limits keep a wrong description
from running forever.
