# Python

Check: `python -m compileall -q src`, `python -m pytest -q`, then `ruff check` and `mypy` or `pyright` when the project uses them. Use the project's environment (`uv run`, `poetry run`, `.venv`).

**Traps**
- Default values are made once: `def f(items=[])` shares the list. Use `None` and create it inside.
- Closures read variables late: `[lambda: i for i in range(3)]` all give 2. Bind with `lambda i=i: i`.
- `is` compares identity: only for `None`, `True`, `False` and enum members.
- `except:` also catches `KeyboardInterrupt`; use `except Exception`. Keep the cause with `raise NewError(...) from error`.
- Changing a list or dict while looping over it skips items or raises. Loop over `list(items)`.
- `round(2.5)` is 2 (to the even number). `//` and `%` round down for negatives: `-7 // 2` is -4.
- `[[0] * 3] * 2` holds the same row twice.
- `bool` is an `int`: `isinstance(True, int)` is true.
- Give `open` an `encoding="utf-8"`: before 3.15 the default follows the system (cp1252 on Windows). Add `newline=""` for the `csv` module.
- `datetime.utcnow()` has no time zone and is deprecated (3.12): use `datetime.now(timezone.utc)`. Naive and aware times cannot be compared.
- `subprocess.run([...], check=True, timeout=...)` with a list, not `shell=True`.
- `pickle`, `eval` and `yaml.load` without a safe loader run code from the data.
- `asyncio.create_task`: keep a reference, or the task can vanish. Blocking calls stop the loop; use `asyncio.to_thread`. Prefer `asyncio.TaskGroup` (3.11+).
- On Windows and macOS `multiprocessing` starts a new interpreter: protect the start with `if __name__ == "__main__":`.

**By version**
- 3.9 `list[int]`, `removeprefix`; 3.10 `match`, `X | None`; 3.11 `tomllib`, `ExceptionGroup`, `Self`; 3.12 `type` statement, `def f[T](x: T)`, any quotes inside f-strings, `distutils` is gone; 3.13 removed `cgi`, `telnetlib` and other old modules; 3.14 annotations are evaluated late, template strings `t"..."`.
- `from __future__ import annotations` allows new annotation syntax on older versions, but not at run time (`isinstance`, pydantic models on 3.9).

**Typing:** `Sequence` or `Iterable` for parameters, `list` for results. `dataclass(slots=True, frozen=True)` for values; a mutable default needs `field(default_factory=list)`.
