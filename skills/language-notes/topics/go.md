# Go

Check: `gofmt -l .`, `go vet ./...`, `go test ./...`, with `-race` for concurrent code. The `go` line in `go.mod` decides which language features work.

**Traps**
- Every error is a value: check it at once, add context with `fmt.Errorf("read %s: %w", path, err)`, compare with `errors.Is` and `errors.As`, never with `==` on a wrapped error.
- A nil pointer inside an interface is not nil: return `nil`, not a typed nil `*MyError`.
- Writing to a nil map panics; appending to a nil slice works. Reading a missing map key gives the zero value: use `value, ok := m[key]`.
- `append` may write into the array of another slice. Copy with `slices.Clone` or cut with `s[:n:n]` before handing a part away.
- `for i := range items` gives the index. The value is a copy: change `items[i]`, not the loop variable. Before `go 1.22` in `go.mod`, closures share one loop variable.
- `defer` runs at the end of the function, not of the loop body; its arguments are evaluated at once.
- `:=` in an inner block makes a new variable and hides the outer one, often `err`.
- Strings are bytes: `len("é")` is 2. `for _, r := range s` gives runes.
- Close `resp.Body` after `http.Get`, also when you do not read it. The default client has no time limit: set `http.Client{Timeout: ...}`.
- Each goroutine needs a way to end: pass a `context.Context` as the first parameter, call `cancel`. Only the sender closes a channel. `wg.Add` comes before `go`.
- Do not copy a struct with a `sync.Mutex`; use pointer receivers for all methods of such a type.
- `json` sees only exported fields; use tags. Numbers in `any` become `float64`.
- Map order is random. Sort the keys for stable output.

**By version:** 1.18 generics; 1.21 `slices`, `maps`, `min`, `max`, `clear`, `log/slog`; 1.22 `for i := range 10`, own loop variables, `GET /items/{id}` in `http.ServeMux`; 1.23 iterator functions in `range`; 1.24 `tool` lines in `go.mod`, `t.Context()`; 1.25 `wg.Go`.

**Style:** accept interfaces, return structs; small interfaces, declared where they are used; no `GetX` for a getter; table tests with `t.Run`.
