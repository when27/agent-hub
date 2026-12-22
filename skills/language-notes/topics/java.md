# Java and Kotlin

Check: `./gradlew build` or `mvn -q verify`, always with the project's wrapper. The toolchain or `maven.compiler.release` decides the version.

**Java traps**
- `==` compares references: `equals` for text and boxed numbers (`Integer` works by accident only from -128 to 127). A null `Integer` in arithmetic throws.
- Override `equals` and `hashCode` together, or use a `record`. Never change a key that is in a map.
- `List.of` and `stream().toList()` cannot be changed, `Arrays.asList` has a fixed size. Removing inside a for-each loop throws: `removeIf`.
- `try (var in = ...)` for everything that closes, also `Files.lines` and `Files.walk`.
- `new BigDecimal("0.1")`, not `0.1`. `BigDecimal.equals` also compares the scale: use `compareTo`.
- `java.time` instead of `Date` and `SimpleDateFormat` (not safe across threads).
- Do not swallow `InterruptedException`: call `Thread.currentThread().interrupt()`.
- Name the character set. Since 18 the default is UTF-8, before that it follows the system.
- A stream can be used once. `Collectors.toMap` throws on duplicate keys and null values.
- Text blocks `"""` strip common indentation. `String.format` follows the user's locale: pass `Locale.ROOT`.

**By version:** 10 `var`; 14 switch expressions; 16 `record`, `instanceof` patterns; 17 sealed types; 21 virtual threads, pattern `switch`, record patterns, `getFirst`; 25 is the next long-term version after 21. Virtual threads should not be pooled.

**Kotlin**
- `!!` throws on null: use `?.`, `?:` or `requireNotNull`. Types from Java are unchecked (`String!`).
- `val` stops reassigning, not changing; `List` is a read-only view.
- `data class`: only constructor properties count for `equals` and `copy`.
- Coroutines: no `GlobalScope`. `runCatching` and `catch (e: Exception)` also swallow `CancellationException`: throw it again. Blocking work belongs in `withContext(Dispatchers.IO)`.
- `lateinit` fails when it is read too early; `by lazy` is safe.
- `==` is `equals`, `===` is identity. `when` as an expression must cover every case.

**Minecraft mods:** the game, loader (Fabric, NeoForge, Forge), mappings and Java version belong together: read `gradle.properties` first (1.20.5 and later need at least Java 21). Client-only classes crash a server.
