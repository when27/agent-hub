# Language notes

One short page per language: what models and people often get wrong, what changed between versions, and how to check the result. Reading the page is cheaper than searching the web for each of these points.

- Load only the language you are about to write: `get_skills {"names":["language-notes/python"]}`. Do not load all of them.
- Find the version first, in the project's own files: `package.json` engines, `tsconfig.json`, `pyproject.toml`, `Cargo.toml` edition and rust-version, `go.mod`, `*.csproj` LangVersion and TargetFramework, `CMakeLists.txt` CXX_STANDARD, `project.godot`. Use only what that version has.
- The project's own style, helpers and linter settings win over this page.
- Check with the project's own command. The commands here are the usual ones when the project has none.
- For a library, read its installed source or types (`node_modules`, `site-packages`, `~/.cargo/registry`) before the web: that is the version in use.
- A page can be out of date or wrong. When the compiler or the official documentation disagrees, they are right.
