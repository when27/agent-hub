# C# and Unity

Check: `dotnet build -warnaserror`, `dotnet test`. `TargetFramework` and `LangVersion` in the project file decide what is allowed.

**Traps**
- `async void` only for event handlers: its errors end the process. Return `Task`. `.Result` and `.Wait()` can block forever in UI code.
- Pass `CancellationToken` through. `HttpClient`: one shared instance or `IHttpClientFactory`, not one per call.
- `IEnumerable` from LINQ runs again on each use; `ToList()` when you need it twice. `First()` throws on empty, `FirstOrDefault()` returns the default (0 for numbers).
- `struct` values are copied: changing `list[0].X` does not compile, and changing a copy does nothing. Prefer `readonly struct` and `record`.
- `decimal` for money, `double` for measurements. `Math.Round(2.5)` is 2 unless you pass `MidpointRounding.AwayFromZero`.
- Text from numbers and dates follows the user's culture: pass `CultureInfo.InvariantCulture` for files and protocols. Compare with `StringComparison.Ordinal`.
- `using var` for everything `IDisposable`. Unsubscribe from events, or the object stays in memory.
- Nullable annotations are warnings only; data from outside can still be null. `!` just silences.
- `Path.Combine(a, b)` returns `b` alone when `b` is absolute.
- `DateTime.UtcNow` or `DateTimeOffset`, not `DateTime.Now`, for stored times.

**By version:** C# 9 `record`, `init`; 10 file-scoped namespaces, global usings; 11 raw strings `"""`, `required`; 12 primary constructors, collection expressions `[1, 2]`; 13 `params` collections, `Lock`; 14 extension members, `field` in properties. C# 12 belongs to .NET 8, 13 to .NET 9, 14 to .NET 10.

**Unity**
- Unity 2021 to 6 compile C# 9 without `init` and records unless you add the missing `IsExternalInit` type. No C# 10 or newer syntax.
- `== null` on a `UnityEngine.Object` is also true for destroyed objects; `?.` and `??` skip that check, so do not use them on components.
- The Unity API works on the main thread only. Physics goes into `FixedUpdate`, input into `Update`, camera follow into `LateUpdate`; multiply by `Time.deltaTime` in `Update`.
- `GetComponent`, `Find`, `Camera.main`, LINQ and string building in `Update` cost time and garbage: look them up in `Awake`.
- Class and file name must match for a `MonoBehaviour`. Use `[SerializeField] private` instead of public fields; renaming a field loses its saved value without `[FormerlySerializedAs]`.
- Keep `.meta` files with their assets. `Rigidbody.velocity` became `linearVelocity` in Unity 6.
