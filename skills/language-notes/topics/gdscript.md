# GDScript (Godot 4)

Check: `godot --headless --check-only --script res://file.gd`; import first with `godot --headless --import`. `config/features` in `project.godot` names the version. Most examples on the web are for Godot 3.

**Godot 3 to 4**

| Godot 3 | Godot 4 |
| --- | --- |
| `export var speed = 10` | `@export var speed := 10` |
| `onready var x = $X` | `@onready var x: Node = $X` |
| `yield(obj, "signal")` | `await obj.signal` |
| `connect("pressed", self, "_on_pressed")` | `pressed.connect(_on_pressed)` |
| `emit_signal("hit", 3)` | `hit.emit(3)` |
| `instance()` | `instantiate()` |
| `move_and_slide(velocity)` | set `velocity`, then `move_and_slide()` |
| `KinematicBody2D`, `Spatial`, `Sprite` | `CharacterBody2D`, `Node3D`, `Sprite2D` |
| `setget` | `var x: set = _set_x, get = _get_x` |
| `File.new()` | `FileAccess.open(path, FileAccess.READ)` |
| `rand_range`, `deg2rad`, `stepify` | `randf_range`, `deg_to_rad`, `snapped` |
| `PoolStringArray` | `PackedStringArray` |
| `tool` | `@tool` |
| `Tween` node | `create_tween()` |

**Traps**
- `move_and_slide()` already uses the frame time: do not multiply `velocity` by `delta`, only gravity and acceleration. Physics goes into `_physics_process`.
- `$Child` is null before `_ready`: use `@onready`. Children become ready before their parent.
- `queue_free()` removes at the end of the frame; test old references with `is_instance_valid(node)`.
- `5 / 2` is 2. Write `5 / 2.0`.
- Arrays and dictionaries are shared, also when exported from a `Resource`: `duplicate(true)`, or "Local to Scene".
- Never `call` tree changes from a physics callback or a thread: `call_deferred("add_child", node)`.
- Static types (`: int`, `:=`, `-> void`) find errors early and run faster. `Array[Enemy]` is typed; typed dictionaries need 4.4.
- `res://` is read-only in an exported game: save into `user://`. `load()` on a file from outside can run its script, so read saves as JSON or with `FileAccess.get_var()` without objects.
- Files that are imported (`.png`, `.wav`) do not exist under that name after export: use `load`, not `FileAccess`.
- Indentation is tabs by default; mixing with spaces is an error.
- Do not edit `.tscn` ids by hand, and keep the `.uid` files (4.4+) with their scripts.
