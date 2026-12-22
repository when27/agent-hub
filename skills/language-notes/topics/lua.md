# Lua and Luau

Check: `luac -p file.lua`, `luacheck`, for Roblox `luau-analyze` or `selene`.

First find the dialect: 5.1 and LuaJIT (many games, Neovim, LÖVE, World of Warcraft), 5.3 and 5.4 (standalone), Luau (Roblox).

**Traps**
- Lists start at 1. `#t` is only reliable without holes: `t[#t] = nil` removes the last, `t[3] = nil` in the middle makes a hole. Use `table.remove`.
- Variables are global unless you write `local`. Functions must be declared above their use: `local f; f = function() ... end` for two that call each other.
- Only `nil` and `false` are false: `0` and `""` are true.
- `a and b or c` gives `c` when `b` is false or nil.
- `~=` is "not equal". There is no `continue` (5.2+ and LuaJIT have `goto`, Luau has `continue`), and no `+=` except in Luau.
- `obj:method(x)` passes `obj` as `self`, `obj.method(x)` does not.
- `ipairs` stops at the first nil, `pairs` has no fixed order. Do not add keys while looping; setting existing ones to nil is allowed.
- `{ f() }` keeps all results, `{ f(), 1 }` only the first of `f()`. `select("#", ...)` counts also nil.
- Patterns are not regular expressions: `%d`, `%s`, `%.`, no `|`. `string.find(text, "a.b", 1, true)` searches plain text.
- Strings in a loop: collect in a table, then `table.concat`.
- Tables are passed by reference; there is no built-in copy.
- `pcall(f, a)` returns `ok, result or error`. `error(message, 0)` leaves out the position.
- An inherited class: `setmetatable(obj, Class)` with `Class.__index = Class`.

**By version:** 5.1 and LuaJIT have `unpack`, `setfenv`, no integers (all numbers are doubles, exact to 2^53). 5.2+ has `table.unpack`, `_ENV`, `goto`. 5.3+ has integers, `//`, `&`, `|`, `>>`, and `10 / 2` is `5.0`. 5.4 has `<const>` and `<close>`. LuaJIT has `bit.band` and `ffi`.

**Roblox:** `task.wait`, `task.spawn` and `task.delay`, not `wait` or `spawn`. `WaitForChild` on the client. The server must check everything that comes through a `RemoteEvent`. `DataStore` calls go into `pcall`. Set `Parent` last. `--!strict` turns on type checking.

**Mods from others:** `loadstring` and `load` run code. Give `load` an environment (`load(text, name, "t", env)` from 5.2).
