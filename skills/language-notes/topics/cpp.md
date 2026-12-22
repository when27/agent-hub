# C++

Check: build with `-Wall -Wextra -Wpedantic` (`/W4` for MSVC), run tests with `-fsanitize=address,undefined` (`/fsanitize=address` for MSVC). `CMAKE_CXX_STANDARD` decides the language version; MSVC needs `/std:c++20`.

**Traps**
- Undefined behavior: signed overflow, reading past the end, uninitialized values, using a moved-away or freed object, breaking strict aliasing. Use `std::memcpy` or `std::bit_cast` (20) to read raw bytes as another type.
- `push_back`, `insert` and `erase` make iterators, pointers and references of a `vector` invalid. Remove with `std::erase_if` (20) or erase-remove.
- `std::string_view` and `std::span` do not own anything: never return one that points to a local or temporary.
- `for (auto item : items)` copies. Use `const auto&`, or `auto&` to change. `auto` drops references and const.
- `size() - 1` on an empty container is a huge number: sizes are unsigned. Comparing signed with unsigned goes wrong for negatives: `std::cmp_less` (20) or `std::ssize`.
- `map[key]` inserts a missing key; use `find`, `contains` (20) or `at`.
- A class with a virtual function needs a virtual destructor. Mark overrides `override`, one-argument constructors `explicit`. Passing a derived object by value cuts it.
- Rule of zero: let `unique_ptr`, `vector` and `string` own things; with a custom destructor, define or delete all five special members. No `new` or `delete` in normal code: `std::make_unique`.
- Lambdas that outlive the scope must not capture by `&` or a bare `this`.
- Order of static objects across files is not defined. Use a function-local static.
- `std::endl` flushes each time; `'\n'` does not. `char` may be signed: cast to `unsigned char` before `std::isalpha`.
- `std::thread` must be joined, or the program ends; `std::jthread` (20) does it. `volatile` is not for threads, `std::atomic` is. Wait on a condition variable with a predicate.

**By version:** 17 structured bindings, `if constexpr`, `optional`, `variant`, `filesystem`; 20 concepts, ranges, `format`, `<=>`, designated initializers, modules (tools still differ); 23 `expected`, `print`, `std::byteswap`, `import std`.

**Windows and binary files**
- Open binary files with `std::ios::binary`. Do not read a struct directly unless its layout is fixed: padding, `long` (4 bytes on Windows, 8 on Linux) and byte order differ. Use `std::uint32_t` and `static_assert(sizeof(Header) == 32)`.
- `windows.h` defines `min` and `max`: set `NOMINMAX`. Use the `W` functions and UTF-16 for paths.

**Unreal Engine:** object pointers need `UPROPERTY()` (`TObjectPtr`) or the collector frees them; use `TArray`, `FString`, `UE_LOG`, `check`; the include `"Name.generated.h"` comes last; exceptions and RTTI are off by default.
