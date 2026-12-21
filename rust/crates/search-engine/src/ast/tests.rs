//! Unit tests matching `src/ast-index.test.js` plus UTF-16, limits, and batch coverage.

use super::text::utf16_len;
use super::*;

fn assert_relation_shape(relations: &[AstRelation]) {
    let limits = AstLimits::default();
    for relation in relations {
        assert!(
            matches!(relation.kind.as_str(), "import" | "call" | "reference"),
            "bad relation kind: {}",
            relation.kind
        );
        assert!(!relation.target.is_empty());
        assert!(utf16_len(&relation.target) <= limits.max_import_target_length);
        assert!(
            !relation
                .target
                .chars()
                .any(|ch| ch <= '\u{001F}' || ch == '\u{007F}')
        );
        if let Some(caller) = &relation.caller {
            assert!(!caller.is_empty());
            assert!(utf16_len(caller) <= limits.max_caller_length);
            assert!(
                !caller
                    .chars()
                    .any(|ch| ch <= '\u{001F}' || ch == '\u{007F}')
            );
        }
        assert!(relation.line >= 1);
        assert!(relation.column >= 1);
        if relation.kind == "call" {
            assert!(relation.via.is_some());
        } else {
            assert!(relation.via.is_none());
        }
    }
}

fn analyze_ok(index: &mut NativeAstIndexCore, rel_path: &str, text: &str) -> AstAnalysisResult {
    index
        .analyze(rel_path, text)
        .expect("analyze succeeds")
        .expect("supported path within limits")
}

fn analyze_file_ok(rel_path: &str, text: &str, limits: &AstLimits) -> AstAnalysisResult {
    analyze_file(rel_path, text, limits)
        .expect("analyze_file succeeds")
        .expect("supported path within limits")
}

fn symbol<'a>(result: &'a AstAnalysisResult, name: &str) -> &'a AstSymbol {
    result
        .symbols
        .iter()
        .find(|symbol| symbol.name == name)
        .unwrap_or_else(|| panic!("missing symbol {name}"))
}

fn empty_stats() -> AstStats {
    AstStats {
        closed: false,
        cached_trees: 0,
        cached_chars: 0,
        languages: 0,
        parses: 0,
        full_parses: 0,
        incremental_parses: 0,
        unchanged_reuses: 0,
        edits: 0,
        evictions: 0,
        disposals: 0,
    }
}

#[test]
fn default_limits_match_ast_limits() {
    assert_eq!(
        AstLimits::default(),
        AstLimits {
            max_cached_trees: 32,
            max_cache_chars: 4 * 1024 * 1024,
            max_text_chars: 512 * 1024,
            max_symbols_per_file: 1000,
            max_name_length: 200,
            max_chunk_lines: 60,
            max_chunk_chars: 4000,
            max_chunks_per_file: 40,
            max_relations_per_file: 2000,
            max_caller_length: 300,
            max_import_target_length: 300,
        }
    );
}

#[test]
fn language_mapping_matches_reference() {
    assert_eq!(ast_language_for_path("src/app.js"), Some("javascript"));
    assert_eq!(ast_language_for_path("src/app.mjs"), Some("javascript"));
    assert_eq!(ast_language_for_path("src/app.cjs"), Some("javascript"));
    assert_eq!(ast_language_for_path("src/app.jsx"), Some("javascript"));
    assert_eq!(ast_language_for_path("src/app.ts"), Some("typescript"));
    assert_eq!(ast_language_for_path("src/app.mts"), Some("typescript"));
    assert_eq!(ast_language_for_path("src/app.cts"), Some("typescript"));
    assert_eq!(ast_language_for_path("src/app.tsx"), Some("tsx"));
    assert_eq!(ast_language_for_path("src/app.TSX"), Some("tsx"));
    assert_eq!(ast_language_for_path("pkg/service.py"), Some("python"));
    assert_eq!(ast_language_for_path("pkg/stub.pyi"), Some("python"));
    assert_eq!(ast_language_for_path("tools/build.ps1"), Some("powershell"));
    assert_eq!(
        ast_language_for_path("tools/module.psm1"),
        Some("powershell")
    );
    assert_eq!(ast_language_for_path("README.md"), None);
    assert_eq!(ast_language_for_path("main.go"), None);
    assert_eq!(ast_language_for_path(""), None);
    assert_eq!(ast_language_for_path(".js"), None);
    assert_eq!(ast_language_for_path("src/.js"), None);
    assert_eq!(ast_language_for_path("a.js/b"), None);
    assert_eq!(ast_language_for_path("foo."), None);
}

#[test]
fn split_text_lines_matches_reference() {
    assert_eq!(split_text_lines(""), Vec::<&str>::new());
    assert_eq!(split_text_lines("\n"), vec![""]);
    assert_eq!(split_text_lines("a"), vec!["a"]);
    assert_eq!(split_text_lines("a\n"), vec!["a"]);
    assert_eq!(split_text_lines("a\r\n"), vec!["a"]);
    assert_eq!(split_text_lines("a\r"), vec!["a\r"]);
    assert_eq!(split_text_lines("a\r\nb"), vec!["a", "b"]);
    assert_eq!(split_text_lines("a\r\r\nb"), vec!["a\r", "b"]);
    assert_eq!(split_text_lines("a\n\n"), vec!["a", ""]);
    assert_eq!(split_text_lines("a\r\n\r\n"), vec!["a", ""]);
    assert_eq!(split_text_lines("\r\n"), vec![""]);
    assert_eq!(split_text_lines("a\nb\nc"), vec!["a", "b", "c"]);
}

#[test]
fn unsupported_paths_and_empty_files() {
    let mut index = NativeAstIndexCore::new(AstLimits::default());
    assert_eq!(
        index
            .analyze("README.md", "export function notCode() {}")
            .unwrap(),
        None
    );
    assert_eq!(index.analyze("main.go", "func main() {}").unwrap(), None);
    assert_eq!(
        analyze_ok(&mut index, "src/empty.ts", ""),
        AstAnalysisResult {
            symbols: Vec::new(),
            chunks: Vec::new(),
            relations: Vec::new(),
        }
    );
    index.close();

    let limits = AstLimits::default();
    assert_eq!(
        analyze_file("README.md", "export function notCode() {}", &limits)
            .expect("analyze_file succeeds"),
        None
    );
    assert_eq!(
        analyze_file("main.go", "func main() {}", &limits).expect("analyze_file succeeds"),
        None
    );
    assert_eq!(
        analyze_file("src/empty.ts", "", &limits).expect("analyze_file succeeds"),
        Some(AstAnalysisResult {
            symbols: Vec::new(),
            chunks: Vec::new(),
            relations: Vec::new(),
        })
    );
}

#[test]
fn powershell_dispatch_delegates_to_powershell_module_without_tree_sitter_stats() {
    let limits = AstLimits::default();
    let text = "function Get-Thing {\n  return 1\n}\n";
    let mut index = NativeAstIndexCore::new(limits.clone());
    let result = analyze_ok(&mut index, "tools/mod.psm1", text);
    assert_eq!(
        result,
        crate::powershell::extract_powershell_document(text, "tools/mod.psm1", &limits)
    );
    assert_eq!(
        analyze_file("tools/mod.psm1", text, &limits).expect("analyze_file succeeds"),
        Some(result.clone())
    );
    assert_relation_shape(&result.relations);
    let stats = index.stats();
    assert_eq!(stats.languages, 0);
    assert_eq!(stats.parses, 0);
    assert_eq!(stats.cached_trees, 0);
    assert_eq!(stats.cached_chars, 0);
    assert_eq!(stats.disposals, 0);
    index.close();

    let tiny_limits = AstLimits {
        max_text_chars: 10,
        ..AstLimits::default()
    };
    let mut tiny = NativeAstIndexCore::new(tiny_limits.clone());
    assert_eq!(
        tiny.analyze("tools/build.ps1", "function Get-Thing {}")
            .unwrap(),
        None
    );
    assert_eq!(tiny.stats().parses, 0);
    assert_eq!(tiny.stats().languages, 0);
    tiny.close();
    assert_eq!(
        analyze_file("tools/build.ps1", "function Get-Thing {}", &tiny_limits)
            .expect("analyze_file succeeds"),
        None
    );
}

#[test]
fn typescript_symbols_and_relations() {
    let text = [
        "@sealed",
        "export class Outer<T extends Base = Base> {",
        "  @dec",
        "  async method<U>(arg: U, opt?: Options): Promise<Result<U>> {",
        "    function inner(label: string): string {",
        "      return helper<U>(arg);",
        "    }",
        "    return inner('x');",
        "  }",
        "  arrow: Handler = (x: T) => other(x);",
        "}",
        "export function multiline<T>(",
        "  first: T,",
        "  second: T,",
        "): Promise<T> {",
        "  return Promise.resolve(first);",
        "}",
        "",
    ]
    .join("\n");
    let mut index = NativeAstIndexCore::new(AstLimits::default());
    let result = analyze_ok(&mut index, "src/app.ts", &text);

    let outer = symbol(&result, "Outer");
    assert_eq!(
        outer,
        &AstSymbol {
            name: "Outer".to_string(),
            kind: "class".to_string(),
            line: 2,
            column: 14,
            start_line: 1,
            end_line: 11,
            container: None,
        }
    );
    let method = symbol(&result, "method");
    assert_eq!(method.kind, "method");
    assert_eq!(method.container.as_deref(), Some("Outer"));
    assert_eq!(method.line, 4);
    assert_eq!(method.column, 9);
    assert_eq!(method.start_line, 3);
    assert_eq!(method.end_line, 9);
    assert_eq!(
        result
            .symbols
            .iter()
            .filter(|symbol| symbol.name == "method")
            .count(),
        1
    );
    let inner = symbol(&result, "inner");
    assert_eq!(inner.kind, "function");
    assert_eq!(inner.container.as_deref(), Some("method"));
    assert_eq!(inner.line, 5);
    assert_eq!(inner.start_line, 5);
    assert_eq!(inner.end_line, 7);
    let arrow = symbol(&result, "arrow");
    assert_eq!(arrow.kind, "method");
    assert_eq!(arrow.container.as_deref(), Some("Outer"));
    assert_eq!(arrow.start_line, 10);
    assert_eq!(arrow.end_line, 10);
    let multiline = symbol(&result, "multiline");
    assert_eq!(multiline.line, 12);
    assert_eq!(multiline.start_line, 12);
    assert_eq!(multiline.end_line, 17);
    for symbol in &result.symbols {
        assert!(symbol.line >= 1 && symbol.column >= 1);
        assert!(symbol.start_line <= symbol.line && symbol.line <= symbol.end_line);
    }
    assert_relation_shape(&result.relations);
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "helper"
            && relation.caller.as_deref() == Some("Outer.method.inner")
            && relation.line == 6
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "other"
            && relation.caller.as_deref() == Some("Outer.arrow")
            && relation.line == 10
    }));

    let tsx_text = [
        "import React from \"react\";",
        "export function App<Props extends {}>({ value }: Props) {",
        "  return <Widget label={value}>{format(value)}</Widget>;",
        "}",
        "",
    ]
    .join("\n");
    let tsx = analyze_ok(&mut index, "src/App.tsx", &tsx_text);
    let app = symbol(&tsx, "App");
    assert_eq!(
        app,
        &AstSymbol {
            name: "App".to_string(),
            kind: "function".to_string(),
            line: 2,
            column: 17,
            start_line: 2,
            end_line: 4,
            container: None,
        }
    );
    assert!(
        tsx.relations
            .iter()
            .any(|relation| relation.kind == "import" && relation.target == "react")
    );
    assert!(tsx.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "format"
            && relation.caller.as_deref() == Some("App")
    }));
    assert!(tsx.relations.iter().any(|relation| {
        relation.kind == "reference"
            && relation.target == "Widget"
            && relation.caller.as_deref() == Some("App")
    }));
    assert_relation_shape(&tsx.relations);
    index.close();
}

#[test]
fn python_symbols_and_relations() {
    let text = [
        "import os, sys as system",
        "from .pkg.mod import Thing, other as alias",
        "",
        "@decorator",
        "class Service(Base):",
        "    @property",
        "    def value(self):",
        "        return self._v",
        "    async def run(self, item: Thing) -> Result:",
        "        def inner(x):",
        "            return helper(x)",
        "        return inner(item)",
        "    class Nested:",
        "        def nested_method(self):",
        "            pass",
        "def top():",
        "    return Service()",
        "",
    ]
    .join("\n");
    let mut index = NativeAstIndexCore::new(AstLimits::default());
    let result = analyze_ok(&mut index, "pkg/service.py", &text);
    let service = symbol(&result, "Service");
    assert_eq!(
        service,
        &AstSymbol {
            name: "Service".to_string(),
            kind: "class".to_string(),
            line: 5,
            column: 7,
            start_line: 4,
            end_line: 15,
            container: None,
        }
    );
    let value = symbol(&result, "value");
    assert_eq!(value.kind, "method");
    assert_eq!(value.container.as_deref(), Some("Service"));
    assert_eq!(value.start_line, 6);
    assert_eq!(value.end_line, 8);
    let run = symbol(&result, "run");
    assert_eq!(run.kind, "method");
    assert_eq!(run.container.as_deref(), Some("Service"));
    assert_eq!(run.line, 9);
    assert_eq!(run.column, 15);
    assert_eq!(run.start_line, 9);
    assert_eq!(run.end_line, 12);
    let inner = symbol(&result, "inner");
    assert_eq!(inner.kind, "function");
    assert_eq!(inner.container.as_deref(), Some("run"));
    assert_eq!(inner.start_line, 10);
    assert_eq!(inner.end_line, 11);
    let nested = symbol(&result, "Nested");
    assert_eq!(nested.kind, "class");
    assert_eq!(nested.container.as_deref(), Some("Service"));
    let nested_method = symbol(&result, "nested_method");
    assert_eq!(nested_method.kind, "method");
    assert_eq!(nested_method.container.as_deref(), Some("Nested"));
    assert_eq!(
        result
            .symbols
            .iter()
            .filter(|symbol| symbol.name == "nested_method")
            .count(),
        1
    );
    let top = symbol(&result, "top");
    assert_eq!(top.kind, "function");
    assert_eq!(top.line, 16);

    let import_targets: Vec<&str> = result
        .relations
        .iter()
        .filter(|relation| relation.kind == "import")
        .map(|relation| relation.target.as_str())
        .collect();
    assert_eq!(import_targets, vec!["os", "sys", ".pkg.mod"]);
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "helper"
            && relation.caller.as_deref() == Some("Service.run.inner")
            && relation.line == 11
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "inner"
            && relation.caller.as_deref() == Some("Service.run")
            && relation.line == 12
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "Service"
            && relation.caller.as_deref() == Some("top")
            && relation.line == 17
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "reference"
            && relation.target == "Thing"
            && relation.caller.as_deref() == Some("Service.run")
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "reference" && relation.target == "Base" && relation.line == 5
    }));
    assert_relation_shape(&result.relations);
    for relation in &result.relations {
        assert!(
            !relation
                .target
                .chars()
                .any(|ch| matches!(ch, ';' | '{' | '}' | '(' | ')' | '\n')),
            "raw source leaked into target: {}",
            relation.target
        );
    }
    index.close();
}

#[test]
fn ast_chunks_align_to_declarations_include_gaps_and_stay_bounded() {
    let mut index = NativeAstIndexCore::new(AstLimits::default());
    let small_text = [
        "// header",
        "import { helper } from \"./util\";",
        "",
        "export function alpha() {",
        "  return helper(1);",
        "}",
        "",
        "const trailing = 1;",
        "",
    ]
    .join("\n");
    let small = analyze_ok(&mut index, "src/chunks.js", &small_text);
    let chunk_meta: Vec<(u32, u32, Option<&str>)> = small
        .chunks
        .iter()
        .map(|chunk| {
            (
                chunk.start_line,
                chunk.end_line,
                chunk.symbol_name.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        chunk_meta,
        vec![(1, 3, None), (4, 6, Some("alpha")), (7, 8, None)]
    );
    assert!(
        small.chunks[0]
            .text
            .starts_with("src/chunks.js:1-3\n// header")
    );
    assert!(small.chunks[0].text.contains("import { helper }"));
    assert!(small.chunks[1].text.contains("export function alpha()"));
    assert!(small.chunks[2].text.contains("const trailing = 1;"));
    let mut covered = std::collections::HashSet::new();
    for chunk in &small.chunks {
        assert!(chunk.start_line <= chunk.end_line);
        assert!(utf16_len(&chunk.text) <= AstLimits::default().max_chunk_chars);
        for line in chunk.start_line..=chunk.end_line {
            covered.insert(line);
        }
    }
    for (index, line) in small_text.split('\n').enumerate() {
        if !line.trim().is_empty() {
            assert!(
                covered.contains(&((index + 1) as u32)),
                "line {} not covered",
                index + 1
            );
        }
    }

    let mut big_lines = vec!["export class Big {".to_string()];
    for method_index in 0..4usize {
        big_lines.push(format!("  method{method_index}() {{"));
        for line_index in 0..18usize {
            big_lines.push(format!("    const x{line_index} = {line_index};"));
        }
        big_lines.push("    return x0;".to_string());
        big_lines.push("  }".to_string());
    }
    big_lines.push("}".to_string());
    let big = analyze_ok(&mut index, "src/big.js", &big_lines.join("\n"));
    for chunk in &big.chunks {
        assert!(chunk.end_line - chunk.start_line < 60);
        assert!(utf16_len(&chunk.text) <= 4000);
    }
    let method_names: std::collections::HashSet<&str> = big
        .chunks
        .iter()
        .filter_map(|chunk| chunk.symbol_name.as_deref())
        .collect();
    for method_index in 0..4usize {
        assert!(method_names.contains(format!("method{method_index}").as_str()));
    }

    let mut huge_lines = vec!["function huge() {".to_string()];
    for i in 0..130usize {
        huge_lines.push(format!("  const value{i} = {i};"));
    }
    huge_lines.push("}".to_string());
    let huge = analyze_ok(&mut index, "src/huge.js", &huge_lines.join("\n"));
    assert!(huge.chunks.len() > 1);
    assert!(
        huge.chunks
            .iter()
            .all(|chunk| chunk.symbol_name.as_deref() == Some("huge"))
    );
    assert!(
        huge.chunks
            .iter()
            .all(|chunk| chunk.end_line - chunk.start_line < 60)
    );
    assert!(
        huge.chunks
            .iter()
            .all(|chunk| utf16_len(&chunk.text) <= 4000)
    );

    let many_functions: Vec<String> = (0..60)
        .map(|i| format!("export function fn{i}() {{ return {i}; }}"))
        .collect();
    let capped = analyze_ok(&mut index, "src/many.js", &many_functions.join("\n"));
    assert_eq!(capped.chunks.len(), 40);
    assert!(capped.symbols.len() <= 60);

    let long_line = format!("const longLine = \"{}\";", "x".repeat(6000));
    let truncated = analyze_ok(&mut index, "src/longline.js", &long_line);
    assert!(!truncated.chunks.is_empty());
    assert!(
        truncated
            .chunks
            .iter()
            .all(|chunk| utf16_len(&chunk.text) <= 4000)
    );
    index.close();
}

#[test]
fn public_build_ast_chunks_accepts_flat_root_blocks() {
    let limits = AstLimits::default();
    let lines = ["a", "b", "c", "d"];
    let blocks = [RootBlock {
        start_line: 2,
        end_line: 3,
        symbol_name: Some("fn".to_string()),
        kind: None,
        children: Vec::new(),
    }];
    let chunks = build_ast_chunks(&lines, "x.js", &blocks, &limits);
    let meta: Vec<(u32, u32, Option<&str>, &str)> = chunks
        .iter()
        .map(|chunk| {
            (
                chunk.start_line,
                chunk.end_line,
                chunk.symbol_name.as_deref(),
                chunk.text.as_str(),
            )
        })
        .collect();
    assert_eq!(
        meta,
        vec![
            (1, 1, None, "x.js:1-1\na"),
            (2, 3, Some("fn"), "x.js:2-3\nb\nc"),
            (4, 4, None, "x.js:4-4\nd"),
        ]
    );
    assert!(build_ast_chunks(&[], "x.js", &blocks, &limits).is_empty());

    let ignored = [
        RootBlock {
            start_line: 0,
            end_line: 0,
            symbol_name: Some("zero".to_string()),
            kind: None,
            children: Vec::new(),
        },
        RootBlock {
            start_line: 10,
            end_line: 12,
            symbol_name: Some("past-end".to_string()),
            kind: None,
            children: Vec::new(),
        },
    ];
    let unchanged = build_ast_chunks(&lines, "x.js", &ignored, &limits);
    assert_eq!(unchanged.len(), 1);
    assert_eq!(unchanged[0].start_line, 1);
    assert_eq!(unchanged[0].end_line, 4);
    assert_eq!(unchanged[0].symbol_name, None);

    let overlapping = [
        RootBlock {
            start_line: 1,
            end_line: 2,
            symbol_name: Some("first".to_string()),
            kind: None,
            children: Vec::new(),
        },
        RootBlock {
            start_line: 2,
            end_line: 3,
            symbol_name: Some("second".to_string()),
            kind: None,
            children: Vec::new(),
        },
    ];
    let merged = build_ast_chunks(&lines, "x.js", &overlapping, &limits);
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[0].start_line, 1);
    assert_eq!(merged[0].end_line, 3);
    assert_eq!(merged[0].symbol_name.as_deref(), Some("first"));
    assert_eq!(merged[1].start_line, 4);
    assert_eq!(merged[1].end_line, 4);
    assert_eq!(merged[1].symbol_name, None);
}

#[test]
fn relations_include_imports_calls_and_references_without_raw_source_text() {
    let text = [
        "import { value } from \"./lib\";",
        "export { other } from \"./other\";",
        "const a = require(\"./a\");",
        "const b = import(\"./b\");",
        "class Greeter {",
        "  greet(name) {",
        "    return this.format(name);",
        "  }",
        "  format(text) { return text; }",
        "}",
        "function main() {",
        "  const g = new Greeter();",
        "  return g.greet(\"x\") + value;",
        "}",
        "function inside() { return require(\"./inside\"); }",
        "",
    ]
    .join("\n");
    let mut index = NativeAstIndexCore::new(AstLimits::default());
    let result = analyze_ok(&mut index, "src/imports.js", &text);
    let imports: Vec<&str> = result
        .relations
        .iter()
        .filter(|relation| relation.kind == "import")
        .map(|relation| relation.target.as_str())
        .collect();
    assert_eq!(imports, vec!["./lib", "./other", "./a", "./b", "./inside"]);
    assert_eq!(
        result
            .relations
            .iter()
            .find(|relation| relation.target == "./inside")
            .and_then(|relation| relation.caller.as_deref()),
        Some("inside")
    );
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "format"
            && relation.caller.as_deref() == Some("Greeter.greet")
            && relation.line == 7
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "Greeter"
            && relation.caller.as_deref() == Some("main")
            && relation.line == 12
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "greet"
            && relation.caller.as_deref() == Some("main")
            && relation.line == 13
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "reference"
            && relation.target == "value"
            && relation.caller.as_deref() == Some("main")
            && relation.line == 13
    }));
    assert_relation_shape(&result.relations);

    let mut noisy_lines = vec![
        "function noisy() {".to_string(),
        "  let total = 0;".to_string(),
    ];
    for _ in 0..2600 {
        noisy_lines.push("  total += noise();".to_string());
    }
    noisy_lines.push("  return total;".to_string());
    noisy_lines.push("}".to_string());
    let bounded = analyze_ok(&mut index, "src/noisy.js", &noisy_lines.join("\n"));
    assert_eq!(bounded.relations.len(), 2000);
    assert_relation_shape(&bounded.relations);
    index.close();
}

#[test]
fn call_receivers_and_module_specifiers_match_reference() {
    let text = [
        "function outer() {",
        "  this.a();",
        "  super.b();",
        "  self.c();",
        "  cls.d();",
        "  obj.e();",
        "  (getObj()).f();",
        "  obj.longLongLongLongLongLongLongLongLongLongLongLongLongLongLongLongLongLongLong.g();",
        "  bare();",
        "  new Foo();",
        "  new Foo.Bar(1);",
        "  require(`./tpl`);",
        "  require(`./tpl${x}`);",
        "  import(`./dyn`);",
        "}",
    ]
    .join("\n");
    let limits = AstLimits::default();
    let result = analyze_file_ok("src/calls.js", &text, &limits);
    let call_via = |target: &str| -> Option<&str> {
        result
            .relations
            .iter()
            .find(|relation| relation.kind == "call" && relation.target == target)
            .and_then(|relation| relation.via.as_deref())
    };
    assert_eq!(call_via("a"), Some("this"));
    assert_eq!(call_via("b"), Some("this"));
    assert_eq!(call_via("c"), Some("this"));
    assert_eq!(call_via("d"), Some("this"));
    assert_eq!(call_via("e"), Some("obj"));
    assert_eq!(call_via("f"), Some("?"));
    assert_eq!(call_via("g"), Some("?"));
    assert_eq!(call_via("bare"), Some(""));
    assert_eq!(call_via("Foo"), Some(""));
    assert_eq!(call_via("Bar"), Some("Foo"));
    let import_targets: Vec<&str> = result
        .relations
        .iter()
        .filter(|relation| relation.kind == "import")
        .map(|relation| relation.target.as_str())
        .collect();
    // Template strings are not `string` nodes, so `require`/`import` with backticks produce no
    // imports (and are skipped as calls) in the reference implementation.
    assert!(import_targets.is_empty());
    assert!(
        result
            .relations
            .iter()
            .all(|relation| relation.target != "require" && relation.target != "import")
    );
    assert!(
        result
            .relations
            .iter()
            .any(|relation| relation.kind == "reference" && relation.target == "x")
    );
    assert_relation_shape(&result.relations);
}

#[test]
fn typescript_declaration_kinds_and_pattern_skips_match_reference() {
    let text = [
        "export interface Shape<T> { area(x: T): number; label?: string; }",
        "export type Alias<T> = T | null;",
        "export enum Color { Red, Green }",
        "export namespace NS { export function inner(): void {} }",
        "declare module 'mod' { export function declared(): void; }",
        "export abstract class Base { abstract run(): void; method(): void {} }",
        "export function overloaded(x: string): string;",
        "export function overloaded(x: number): number;",
        "export function overloaded(x: unknown): unknown { return x; }",
        "const obj = { async go(a) { return helper(a); }, field: 1 };",
        "const arrow = (a, { b, c: d = 2 } = {}) => a + b + d;",
        "function destruct({ a, b }: { a: number; b: number }, ...rest: number[]) { return a + b + rest.length; }",
    ]
    .join("\n");
    let limits = AstLimits::default();
    let result = analyze_file_ok("src/types.ts", &text, &limits);
    let names: Vec<&str> = result
        .symbols
        .iter()
        .map(|symbol| symbol.name.as_str())
        .collect();
    assert_eq!(
        names,
        vec![
            "Shape",
            "Alias",
            "Color",
            "NS",
            "inner",
            "declared",
            "Base",
            "method",
            "overloaded",
            "overloaded",
            "overloaded",
            "arrow",
            "destruct",
        ]
    );
    let kinds: Vec<&str> = result
        .symbols
        .iter()
        .map(|symbol| symbol.kind.as_str())
        .collect();
    assert_eq!(
        kinds,
        vec![
            "interface",
            "type",
            "enum",
            "namespace",
            "function",
            "function",
            "class",
            "method",
            "function",
            "function",
            "function",
            "function",
            "function",
        ]
    );
    assert_eq!(symbol(&result, "inner").container.as_deref(), Some("NS"));
    assert_eq!(symbol(&result, "method").container.as_deref(), Some("Base"));
    // Object literal methods are scopes for relations, but are not emitted as symbols.
    assert!(!result.symbols.iter().any(|symbol| symbol.name == "go"));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "helper"
            && relation.caller.as_deref() == Some("go")
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "reference"
            && relation.target == "x"
            && relation.caller.as_deref() == Some("overloaded")
            && relation.line == 9
    }));
    assert_relation_shape(&result.relations);
}

#[test]
fn python_imports_and_keyword_arguments_match_reference() {
    let text = [
        "from __future__ import annotations",
        "from .. import alpha",
        "from . import beta as b",
        "import a.b.c",
        "import x as y, z",
        "def f(a, b=1, *args, c: int = 2, **kwargs):",
        "    return g(a, key=value, *args, **kwargs)",
        "class A(B, metaclass=Meta):",
        "    def m(self, x: T) -> R:",
        "        return self.other(x) + [i for i in items]",
        "@deco(1)",
        "async def amain():",
        "    await f()",
        "result = lambda x: helper(x)",
    ]
    .join("\n");
    let limits = AstLimits::default();
    let result = analyze_file_ok("pkg/misc.py", &text, &limits);
    let imports: Vec<&str> = result
        .relations
        .iter()
        .filter(|relation| relation.kind == "import")
        .map(|relation| relation.target.as_str())
        .collect();
    assert_eq!(imports, vec!["annotations", "..", ".", "a.b.c", "x", "z"]);
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "g"
            && relation.caller.as_deref() == Some("f")
            && relation.via.as_deref() == Some("")
    }));
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "call"
            && relation.target == "other"
            && relation.caller.as_deref() == Some("A.m")
            && relation.via.as_deref() == Some("this")
    }));
    assert!(
        !result
            .relations
            .iter()
            .any(|relation| relation.kind == "reference" && relation.target == "key")
    );
    assert!(
        result
            .relations
            .iter()
            .any(|relation| relation.kind == "reference" && relation.target == "value")
    );
    assert!(result.relations.iter().any(|relation| {
        relation.kind == "reference"
            && relation.target == "int"
            && relation.caller.as_deref() == Some("f")
    }));
    assert!(
        result
            .relations
            .iter()
            .any(|relation| relation.kind == "reference" && relation.target == "B")
    );
    assert!(
        result
            .relations
            .iter()
            .any(|relation| relation.kind == "reference" && relation.target == "items")
    );
    assert_relation_shape(&result.relations);
}

#[test]
fn unicode_columns_lengths_and_chunk_truncation() {
    let limits = AstLimits::default();
    let js_text = [
        "/* 😀 */ function f() {}",
        "const x = '😀'; function g() {}",
        "const café = () => 1;",
    ]
    .join("\n");
    let result = analyze_file_ok("src/unicode.js", &js_text, &limits);
    // UTF-16 columns: the emoji counts as two code units, not four UTF-8 bytes.
    assert_eq!(symbol(&result, "f").column, 19);
    assert_eq!(symbol(&result, "g").column, 26);
    assert_eq!(symbol(&result, "café").column, 7);

    let python_text = [
        "emoji = \"😀\"; helper()",
        "def café(): pass",
        &format!("def {}(): pass", "é".repeat(150)),
        &format!("def {}(): pass", "é".repeat(201)),
    ]
    .join("\n");
    let python = analyze_file_ok("pkg/unicode.py", &python_text, &limits);
    let helper_call = python
        .relations
        .iter()
        .find(|relation| relation.kind == "call" && relation.target == "helper")
        .expect("helper call recorded");
    assert_eq!(helper_call.line, 1);
    assert_eq!(helper_call.column, 15);
    assert!(python.symbols.iter().any(|symbol| symbol.name == "café"));
    assert!(
        python
            .symbols
            .iter()
            .any(|symbol| symbol.name == "é".repeat(150))
    );
    assert!(
        !python
            .symbols
            .iter()
            .any(|symbol| symbol.name == "é".repeat(201))
    );

    // max_text_chars is measured in UTF-16 code units.
    let tiny_text = AstLimits {
        max_text_chars: 4,
        ..AstLimits::default()
    };
    assert!(
        analyze_file("a.js", "😀😀", &tiny_text)
            .expect("analyze_file succeeds")
            .is_some()
    );
    assert!(
        analyze_file("a.js", "😀😀x", &tiny_text)
            .expect("analyze_file succeeds")
            .is_none()
    );

    // Chunk truncation stops on a character boundary instead of splitting a surrogate pair.
    let cut_inside = AstLimits {
        max_chunk_chars: 14,
        ..AstLimits::default()
    };
    let chunks = analyze_file_ok("a.js", "ab='😀😀';", &cut_inside);
    assert_eq!(chunks.chunks.len(), 1);
    assert_eq!(chunks.chunks[0].text, "a.js:1-1\nab='");
    assert!(utf16_len(&chunks.chunks[0].text) <= 14);
    let cut_exact = AstLimits {
        max_chunk_chars: 15,
        ..AstLimits::default()
    };
    let chunks = analyze_file_ok("a.js", "ab='😀😀';", &cut_exact);
    assert_eq!(chunks.chunks[0].text, "a.js:1-1\nab='😀");
    assert_eq!(utf16_len(&chunks.chunks[0].text), 15);

    // Cached character counts are UTF-16 code units too.
    let mut index = NativeAstIndexCore::new(AstLimits::default());
    let cached_text = "const s = '😀';\n";
    analyze_ok(&mut index, "src/emoji.js", cached_text);
    assert_eq!(index.stats().cached_chars as usize, utf16_len(cached_text));
    index.close();
}

#[test]
fn incremental_parsing_matches_fresh_parses_and_stats() {
    let limits = AstLimits::default();
    let versions = [
        "import { x } from './m';\nfunction a() {\n  return x;\n}\n",
        "import { x } from './m';\nfunction a() {\n  const s = '😀';\n  return x + helper(s);\n}\n",
        "import { x } from './m';\r\nfunction a() {\r\n  return helper('é');\r\n}\r\nexport class B { m() { return a(); } }\r\n",
        "// only comment\n",
    ];
    let mut index = NativeAstIndexCore::new(limits.clone());
    for (i, version) in versions.iter().enumerate() {
        let incremental = analyze_ok(&mut index, "src/incremental.js", version);
        let fresh = analyze_file_ok("src/incremental.js", version, &limits);
        assert_eq!(incremental, fresh);
        match i {
            0 => assert_eq!(
                index.stats(),
                AstStats {
                    cached_trees: 1,
                    cached_chars: 54,
                    languages: 1,
                    parses: 1,
                    full_parses: 1,
                    ..empty_stats()
                }
            ),
            1 => assert_eq!(
                index.stats(),
                AstStats {
                    cached_trees: 1,
                    cached_chars: 84,
                    languages: 1,
                    parses: 2,
                    full_parses: 1,
                    incremental_parses: 1,
                    edits: 1,
                    disposals: 1,
                    ..empty_stats()
                }
            ),
            2 => assert_eq!(
                index.stats(),
                AstStats {
                    cached_trees: 1,
                    cached_chars: 108,
                    languages: 1,
                    parses: 3,
                    full_parses: 1,
                    incremental_parses: 2,
                    edits: 2,
                    disposals: 2,
                    ..empty_stats()
                }
            ),
            _ => assert_eq!(
                index.stats(),
                AstStats {
                    cached_trees: 1,
                    cached_chars: 16,
                    languages: 1,
                    parses: 4,
                    full_parses: 1,
                    incremental_parses: 3,
                    edits: 3,
                    disposals: 3,
                    ..empty_stats()
                }
            ),
        }
    }
    let before_repeat = index.stats();
    analyze_ok(
        &mut index,
        "src/incremental.js",
        versions[versions.len() - 1],
    );
    let after_repeat = index.stats();
    assert_eq!(
        after_repeat.unchanged_reuses,
        before_repeat.unchanged_reuses + 1
    );
    assert_eq!(after_repeat.parses, before_repeat.parses);
    index.close();
    assert_eq!(
        index.stats(),
        AstStats {
            closed: true,
            languages: 0,
            parses: 4,
            full_parses: 1,
            incremental_parses: 3,
            unchanged_reuses: 1,
            edits: 3,
            disposals: 4,
            ..empty_stats()
        }
    );
}

#[test]
fn cache_touch_preserves_recently_used_entry() {
    let limits = AstLimits {
        max_cached_trees: 2,
        ..AstLimits::default()
    };
    let mut index = NativeAstIndexCore::new(limits);
    analyze_ok(&mut index, "src/a.js", "function a() {}");
    analyze_ok(&mut index, "src/b.js", "function b() {}");
    analyze_ok(&mut index, "src/a.js", "function a() {}");
    assert_eq!(index.stats().unchanged_reuses, 1);
    analyze_ok(&mut index, "src/c.js", "function c() {}");
    let after_c = index.stats();
    assert_eq!(after_c.cached_trees, 2);
    assert_eq!(after_c.evictions, 1);
    assert_eq!(after_c.disposals, 1);
    analyze_ok(&mut index, "src/a.js", "function a() {}");
    assert_eq!(index.stats().unchanged_reuses, 2);
    assert_eq!(index.stats().parses, after_c.parses);
    analyze_ok(&mut index, "src/b.js", "function b() {}");
    let after_b = index.stats();
    assert_eq!(after_b.parses, after_c.parses + 1);
    assert_eq!(after_b.full_parses, 4);
    assert_eq!(after_b.evictions, 2);
    assert_eq!(after_b.disposals, 2);
    index.close();
}

#[test]
fn cache_bounds_disposes_on_close_and_rejects_after_close() {
    let limits = AstLimits {
        max_cached_trees: 2,
        max_cache_chars: 240,
        ..AstLimits::default()
    };
    let mut index = NativeAstIndexCore::new(limits);
    for i in 0..5usize {
        let result = analyze_ok(
            &mut index,
            &format!("src/f{i}.js"),
            &format!("function f{i}() {{ return {i}; }}\n"),
        );
        assert_eq!(result.symbols[0].name, format!("f{i}"));
    }
    let before_close = index.stats();
    assert!(before_close.cached_trees <= 2);
    assert!(before_close.cached_chars <= 240);
    assert_eq!(before_close.cached_trees, 2);
    assert_eq!(before_close.cached_chars, 56);
    assert_eq!(before_close.evictions, 3);
    assert_eq!(before_close.disposals, 3);
    assert_eq!(before_close.parses, 5);
    assert_eq!(before_close.full_parses, 5);
    index.close();
    let after_close = index.stats();
    assert!(after_close.closed);
    assert_eq!(after_close.cached_trees, 0);
    assert_eq!(after_close.cached_chars, 0);
    assert_eq!(after_close.languages, 0);
    assert!(after_close.disposals >= before_close.disposals + before_close.cached_trees);
    assert_eq!(after_close.disposals, 5);
    index.close();
    assert_eq!(index.stats(), after_close);
    let error = index.analyze("src/f0.js", "const x = 1;").unwrap_err();
    assert_eq!(error, "AstIndex is closed.");
    assert!(error.to_lowercase().contains("closed"));

    let tiny_limits = AstLimits {
        max_text_chars: 5,
        ..AstLimits::default()
    };
    let mut tiny = NativeAstIndexCore::new(tiny_limits);
    assert_eq!(
        tiny.analyze("src/large.js", "function tooLarge() {}")
            .unwrap(),
        None
    );
    assert_eq!(tiny.stats().parses, 0);
    assert_eq!(tiny.stats().languages, 0);
    tiny.close();
}

#[test]
fn cache_tracks_languages_and_char_limits() {
    let mut index = NativeAstIndexCore::new(AstLimits::default());
    analyze_ok(&mut index, "src/a.js", "const a = 1;");
    analyze_ok(&mut index, "src/b.py", "a = 1");
    analyze_ok(&mut index, "src/c.tsx", "const c = 1;");
    assert_eq!(
        index.stats(),
        AstStats {
            cached_trees: 3,
            cached_chars: 29,
            languages: 3,
            parses: 3,
            full_parses: 3,
            ..empty_stats()
        }
    );
    analyze_ok(&mut index, "src/a.js", "");
    assert_eq!(
        index.stats(),
        AstStats {
            cached_trees: 3,
            cached_chars: 17,
            languages: 3,
            parses: 4,
            full_parses: 3,
            incremental_parses: 1,
            edits: 1,
            disposals: 1,
            ..empty_stats()
        }
    );
    index.close();

    let mut big = NativeAstIndexCore::new(AstLimits {
        max_cache_chars: 10,
        ..AstLimits::default()
    });
    analyze_ok(&mut big, "src/a.js", "const a = 1; function b() {}");
    assert_eq!(
        big.stats(),
        AstStats {
            languages: 1,
            parses: 1,
            full_parses: 1,
            disposals: 1,
            ..empty_stats()
        }
    );
    analyze_ok(&mut big, "src/a.js", "const a = 1;");
    assert_eq!(
        big.stats(),
        AstStats {
            languages: 1,
            parses: 2,
            full_parses: 2,
            disposals: 2,
            ..empty_stats()
        }
    );
    big.close();

    let exact_limits = AstLimits {
        max_cache_chars: 12,
        ..AstLimits::default()
    };
    let mut exact = NativeAstIndexCore::new(exact_limits);
    analyze_ok(&mut exact, "src/a.js", "const a = 1;");
    assert_eq!(exact.stats().cached_trees, 1);
    assert_eq!(exact.stats().cached_chars, 12);
    exact.close();

    // Oversized text for an already cached path evicts the cached entry.
    let mut limited = NativeAstIndexCore::new(AstLimits {
        max_text_chars: 30,
        ..AstLimits::default()
    });
    assert!(
        limited
            .analyze("src/key.js", "function a() {}")
            .unwrap()
            .is_some()
    );
    assert_eq!(limited.stats().cached_trees, 1);
    let oversized = format!("function a() {{ return {}; }}", "x".repeat(40));
    assert_eq!(limited.analyze("src/key.js", &oversized).unwrap(), None);
    assert_eq!(
        limited.stats(),
        AstStats {
            cached_trees: 0,
            cached_chars: 0,
            languages: 1,
            parses: 1,
            full_parses: 1,
            disposals: 1,
            ..empty_stats()
        }
    );
    limited.close();

    // Unsupported paths never load a language or parse anything.
    let mut unsupported = NativeAstIndexCore::new(AstLimits::default());
    assert_eq!(unsupported.analyze("README.md", "text").unwrap(), None);
    assert_eq!(unsupported.stats(), empty_stats());
    unsupported.close();
}

#[test]
fn custom_limits_bound_symbols_chunks_relations_names_and_callers() {
    let limits_symbols = AstLimits {
        max_symbols_per_file: 5,
        max_relations_per_file: 8,
        ..AstLimits::default()
    };
    let many: Vec<String> = (0..30)
        .map(|i| format!("function fn{i}() {{ return helper{i}(); }}"))
        .collect();
    let result = analyze_file_ok("src/symbols.js", &many.join("\n"), &limits_symbols);
    assert_eq!(result.symbols.len(), 5);
    assert_eq!(result.symbols[0].name, "fn0");
    assert_eq!(result.symbols[4].name, "fn4");
    // The raw extraction stops at max_symbols_per_file * 2 blocks.
    assert_eq!(result.chunks.len(), 11);
    assert_eq!(result.chunks[9].end_line, 10);
    assert_eq!(result.chunks[9].symbol_name.as_deref(), Some("fn9"));
    assert_eq!(result.chunks[10].start_line, 11);
    assert_eq!(result.chunks[10].end_line, 30);
    assert_eq!(result.chunks[10].symbol_name, None);
    assert_eq!(result.relations.len(), 8);

    let limits_names = AstLimits {
        max_name_length: 8,
        max_caller_length: 10,
        max_import_target_length: 8,
        ..AstLimits::default()
    };
    let long_text = [
        "export function veryLongFunctionName() { return anotherVeryLongTarget(); }",
        "import { x } from './very-long-module-target';",
        "class ContainerName { methodWithLongName() { return this.anotherLongMethod(); } }",
    ]
    .join("\n");
    let long_result = analyze_file_ok("src/names.js", &long_text, &limits_names);
    assert!(long_result.symbols.is_empty());
    assert!(long_result.relations.is_empty());
    assert_eq!(long_result.chunks.len(), 1);
    assert_eq!(long_result.chunks[0].start_line, 1);
    assert_eq!(long_result.chunks[0].end_line, 3);

    let limits_caller = AstLimits {
        max_caller_length: 10,
        ..AstLimits::default()
    };
    let caller_result = analyze_file_ok(
        "src/caller.js",
        "function veryLongFunctionName() { return helper(); }",
        &limits_caller,
    );
    assert_eq!(caller_result.symbols.len(), 1);
    let call = caller_result
        .relations
        .iter()
        .find(|relation| relation.kind == "call")
        .expect("call relation");
    assert_eq!(call.target, "helper");
    assert_eq!(call.caller, None);

    let limits_import = AstLimits {
        max_import_target_length: 5,
        ..AstLimits::default()
    };
    let import_result = analyze_file_ok(
        "src/import.js",
        "import { x } from './long-module-target';",
        &limits_import,
    );
    assert!(
        import_result
            .relations
            .iter()
            .all(|relation| relation.kind != "import")
    );

    let limits_relations = AstLimits {
        max_relations_per_file: 3,
        ..AstLimits::default()
    };
    let relation_text = [
        "import { x } from './m';",
        "function f() {",
        "  a();",
        "  b();",
        "  c();",
        "  d();",
        "}",
    ]
    .join("\n");
    let relation_result = analyze_file_ok("src/relations.js", &relation_text, &limits_relations);
    assert_eq!(relation_result.relations.len(), 3);
    assert_eq!(relation_result.relations[0].kind, "import");
    assert_eq!(relation_result.relations[0].target, "./m");
    assert_eq!(relation_result.relations[1].target, "a");
    assert_eq!(relation_result.relations[2].target, "b");

    let tiny_chunks = AstLimits {
        max_chunk_chars: 10,
        max_chunk_lines: 1,
        max_chunks_per_file: 1,
        ..AstLimits::default()
    };
    let chunk_text = [
        "// header line",
        "export function alpha() {",
        "  return helper(1);",
        "}",
    ]
    .join("\n");
    let chunk_result = analyze_file_ok("src/limits.js", &chunk_text, &tiny_chunks);
    assert_eq!(chunk_result.chunks.len(), 1);
    assert_eq!(chunk_result.chunks[0].start_line, 1);
    assert_eq!(chunk_result.chunks[0].end_line, 1);
    assert_eq!(chunk_result.chunks[0].symbol_name, None);
    assert_eq!(chunk_result.chunks[0].text, "src/limits");
}

#[test]
fn limits_guard_zero_values() {
    let limits = AstLimits {
        max_cached_trees: 0,
        max_cache_chars: 0,
        max_text_chars: 0,
        max_symbols_per_file: 0,
        max_name_length: 0,
        max_chunk_lines: 0,
        max_chunk_chars: 0,
        max_chunks_per_file: 0,
        max_relations_per_file: 0,
        max_caller_length: 0,
        max_import_target_length: 0,
    };
    let mut index = NativeAstIndexCore::new(limits);
    let result = index.analyze("src/a.js", "function a() {}").unwrap();
    assert!(result.is_some());
    let stats = index.stats();
    assert!(stats.languages <= 1);
    index.close();
}

#[test]
fn malformed_code_is_bounded_and_does_not_panic() {
    let limits = AstLimits::default();
    for (path, text) in [
        ("src/bad.js", "function ( { return ; class Broken {{"),
        ("pkg/bad.py", "def broken(:\n  pass\nclass :\n"),
        ("src/blank.js", "\n\n"),
        ("src/crlf.js", "function a() {\r\n  return b();\r\n}\r\n"),
    ] {
        let result = analyze_file_ok(path, text, &limits);
        assert_relation_shape(&result.relations);
        for chunk in &result.chunks {
            assert!(utf16_len(&chunk.text) <= limits.max_chunk_chars);
            assert!((chunk.end_line - chunk.start_line + 1) as usize <= limits.max_chunk_lines);
        }
    }
    let crlf = analyze_file_ok(
        "src/crlf.js",
        "function a() {\r\n  return b();\r\n}\r\n",
        &limits,
    );
    assert_eq!(crlf.symbols.len(), 1);
    assert_eq!(crlf.symbols[0].name, "a");
    assert!(crlf.chunks.iter().all(|chunk| !chunk.text.contains('\r')));
}

#[test]
fn analyze_files_batch_matches_serial_and_preserves_order() {
    let limits = AstLimits::default();
    let mut items: Vec<(String, String)> = Vec::new();
    for i in 0..24usize {
        items.push((
            format!("src/mod{i}.ts"),
            format!("export function run{i}() {{ return helper{i}(); }}"),
        ));
        items.push((
            format!("pkg/mod{i}.py"),
            format!("def run{i}():\n    return helper{i}()\n"),
        ));
    }
    items.push((
        "src/App.tsx".to_string(),
        "export const App = () => <div />;".to_string(),
    ));
    items.push(("src/empty.js".to_string(), String::new()));
    items.push(("README.md".to_string(), "not code".to_string()));
    items.push((
        "tools/mod.ps1".to_string(),
        "function Get-Thing {\n  return 1\n}\n".to_string(),
    ));
    let batch = analyze_files_batch(&items, &limits).expect("analyze_files_batch succeeds");
    assert_eq!(batch.len(), items.len());
    for (item_index, item) in items.iter().enumerate() {
        let serial = analyze_file(&item.0, &item.1, &limits).expect("analyze_file succeeds");
        assert_eq!(batch[item_index], serial, "batch mismatch at {item_index}");
    }
    for i in 0..24usize {
        let ts = batch[i * 2].as_ref().expect("ts result");
        assert_eq!(symbol(ts, &format!("run{i}")).name, format!("run{i}"));
        let py = batch[i * 2 + 1].as_ref().expect("python result");
        assert_eq!(symbol(py, &format!("run{i}")).name, format!("run{i}"));
    }
    assert_eq!(
        batch.last().unwrap(),
        &analyze_file(
            "tools/mod.ps1",
            "function Get-Thing {\n  return 1\n}\n",
            &limits
        )
        .expect("analyze_file succeeds")
    );
}

#[test]
fn analyze_tree_sitter_file_checks_language_and_limits() {
    let limits = AstLimits::default();
    assert_eq!(
        analyze_tree_sitter_file("x.ts", "function a() {}", "powershell", &limits)
            .expect("analyze_tree_sitter_file succeeds"),
        None
    );
    assert_eq!(
        analyze_tree_sitter_file("x.ts", "function a() {}", "unknown", &limits)
            .expect("analyze_tree_sitter_file succeeds"),
        None
    );
    let result = analyze_tree_sitter_file("x.js", "function a() {}", "javascript", &limits)
        .expect("analyze_tree_sitter_file succeeds")
        .expect("javascript result");
    assert_eq!(symbol(&result, "a").kind, "function");
    let tiny = AstLimits {
        max_text_chars: 5,
        ..AstLimits::default()
    };
    assert_eq!(
        analyze_tree_sitter_file("x.js", "function a() {}", "javascript", &tiny)
            .expect("analyze_tree_sitter_file succeeds"),
        None
    );
}

#[test]
fn symbols_cap_preserves_source_order_and_relation_bounds_use_defaults() {
    let limits = AstLimits::default();
    let overloads = [
        "function f(x: string): string;",
        "function f(x: number): number;",
        "function f(x: unknown): unknown { return x; }",
    ]
    .join("\n");
    let result = analyze_file_ok("src/overloads.ts", &overloads, &limits);
    assert_eq!(result.symbols.len(), 3);
    assert_eq!(result.symbols[0].line, 1);
    assert_eq!(result.symbols[1].line, 2);
    assert_eq!(result.symbols[2].line, 3);
    assert_eq!(result.relations.len(), 1);
    assert_eq!(result.relations[0].target, "x");
    assert_eq!(result.relations[0].caller.as_deref(), Some("f"));
}

#[test]
fn commented_import_meta_relations_are_preserved() {
    let limits = AstLimits::default();
    let cases = [
        ("src/meta.js", "const a = import /*ok*/ .meta.url;\n"),
        ("src/meta.ts", "const a = import /*ok*/ .meta.url;\n"),
        ("src/meta.tsx", "const a = import /*ok*/ .meta.url;\n"),
        ("src/meta2.js", "const a = import. /*ok*/ meta.url;\n"),
        ("src/meta2.ts", "const a = import. /*ok*/ meta.url;\n"),
        ("src/meta2.tsx", "const a = import. /*ok*/ meta.url;\n"),
    ];
    for (rel_path, text) in cases {
        let result = analyze_file_ok(rel_path, text, &limits);
        assert!(
            result.relations.iter().any(|relation| {
                relation.kind == "reference" && relation.target == "meta" && relation.line == 1
            }),
            "missing meta reference for {rel_path}: {:?}",
            result.relations
        );
    }
}

#[test]
fn deeply_nested_expressions_do_not_overflow_the_stack() {
    let limits = AstLimits::default();
    let js_text = format!("const value = {}1{};\n", "(".repeat(2000), ")".repeat(2000));
    let js = analyze_file_ok("src/deep.js", &js_text, &limits);
    assert!(!js.chunks.is_empty());

    let python_text = format!("value = {}1{}\n", "(".repeat(2000), ")".repeat(2000));
    let python = analyze_file_ok("pkg/deep.py", &python_text, &limits);
    assert!(!python.chunks.is_empty());
}

fn item(rel_path: &str, text: &str) -> (String, String) {
    (rel_path.to_string(), text.to_string())
}

fn assert_batch_matches_sequential(
    limits: &AstLimits,
    preload: &[(String, String)],
    batch: &[(String, String)],
    follow_up: &[(String, String)],
) {
    let mut sequential = NativeAstIndexCore::new(limits.clone());
    let mut batched = NativeAstIndexCore::new(limits.clone());
    for (rel_path, text) in preload {
        sequential
            .analyze(rel_path, text)
            .expect("sequential preload succeeds");
        batched
            .analyze(rel_path, text)
            .expect("batched preload succeeds");
    }
    assert_eq!(batched.stats(), sequential.stats(), "preload stats");
    let expected: Vec<Option<AstAnalysisResult>> = batch
        .iter()
        .map(|(rel_path, text)| {
            sequential
                .analyze(rel_path, text)
                .expect("sequential analyze succeeds")
        })
        .collect();
    let actual = batched
        .analyze_batch(batch)
        .expect("analyze_batch succeeds");
    assert_eq!(actual, expected, "batch results");
    assert_eq!(batched.stats(), sequential.stats(), "batch stats");
    for (rel_path, text) in follow_up {
        let expected = sequential
            .analyze(rel_path, text)
            .expect("sequential follow-up succeeds");
        let actual = batched
            .analyze(rel_path, text)
            .expect("batched follow-up succeeds");
        assert_eq!(actual, expected, "follow-up result for {rel_path}");
        assert_eq!(batched.stats(), sequential.stats(), "follow-up stats");
    }
}

#[test]
fn analyze_batch_matches_sequential_for_fresh_duplicates_and_powershell() {
    let limits = AstLimits::default();
    let batch = [
        item("src/a.ts", "export function a() { return helper(); }"),
        item("pkg/b.py", "def b():\n    return helper()\n"),
        item("src/App.tsx", "export const App = () => <div />;"),
        item("src/empty.js", ""),
        item("README.md", "not code"),
        item("tools/run.ps1", "function Get-Thing { return 1 }"),
        item("src/dup.js", "function one() {}"),
        item("src/dup.js", "function one() {}"),
        item("src/dup.js", "function one() { return two(); }"),
        item("tools/run.ps1", "function Get-Other { return 2 }"),
    ];
    let follow_up = [
        item("src/dup.js", "function one() { return three(); }"),
        item("src/a.ts", "export function a() { return helper(1); }"),
        item("src/fresh.js", "function fresh() { return 1; }"),
    ];
    assert_batch_matches_sequential(&limits, &[], &batch, &follow_up);

    let mut empty_index = NativeAstIndexCore::new(AstLimits::default());
    assert!(
        empty_index
            .analyze_batch(&[])
            .expect("empty batch succeeds")
            .is_empty()
    );
    empty_index.close();
    let error = empty_index.analyze_batch(&batch).unwrap_err();
    assert_eq!(error, "AstIndex is closed.");
}

#[test]
fn analyze_batch_matches_sequential_with_cache_evictions_and_oversized_items() {
    let limits = AstLimits {
        max_cached_trees: 2,
        max_cache_chars: 120,
        max_text_chars: 80,
        ..AstLimits::default()
    };
    let preload = [
        item("src/cached.js", "function cached() { return 1; }"),
        item("pkg/cached.py", "def cached():\n    return 1\n"),
    ];
    let oversized = format!("function tooBig() {{\n{}\n}}", "return 1;\n".repeat(30));
    let batch = [
        item("src/cached.js", "function cached() { return 1; }"),
        item("src/cached.js", "function cached() { return 2; }"),
        item("pkg/cached.py", &oversized),
        item("src/f1.js", "function f1() { return one(); }"),
        item("src/f2.ts", "export function f2() { return two(); }"),
        item("pkg/f3.py", "def f3():\n    return three()\n"),
        item("src/f4.js", "function f4() { return four(); }"),
        item("src/f1.js", "function f1() { return one(); }"),
        item("src/huge.js", &oversized),
        item("tools/extra.ps1", "function Get-Thing { return 1 }"),
    ];
    let follow_up = [
        item("src/cached.js", "function cached() { return 3; }"),
        item("src/f4.js", "function f4() { return 44; }"),
        item("src/new.js", "function newOne() { return 5; }"),
    ];
    assert_batch_matches_sequential(&limits, &preload, &batch, &follow_up);
}

fn relation(
    kind: &str,
    target: &str,
    via: Option<&str>,
    caller: Option<&str>,
    line: u32,
    column: u32,
) -> AstRelation {
    AstRelation {
        kind: kind.to_string(),
        target: target.to_string(),
        via: via.map(str::to_string),
        caller: caller.map(str::to_string),
        line,
        column,
    }
}

#[test]
fn encoded_relations_match_javascript_interning_validation_and_duplicates() {
    assert_eq!(
        encode_relations_json(&[]),
        r#"{"strings":[],"tuples":[],"width":6}"#
    );

    let relations = [
        relation("import", "./a", None, None, 1, 1),
        relation("call", "f", Some("f"), Some("f"), 2, 3),
        relation("call", "x", Some(""), Some(""), 2, 4),
        relation("", "skipped-empty-kind", None, None, 1, 1),
        relation("call", "", None, None, 1, 1),
        relation("core", "line-zero", None, None, 0, 1),
        relation("core", "column-zero", None, None, 1, 0),
        relation("reference", "café😀", None, Some("叫"), 3, 4),
        relation("import", "./a", None, Some("f"), 4, 1),
    ];
    assert_eq!(
        encode_relations_json(&relations),
        r#"{"strings":["import","./a","f","call","","x","叫","reference","café😀"],"tuples":[0,1,-1,1,1,-1,3,2,2,2,3,2,3,5,-1,2,4,4,7,8,6,3,4,-1,0,1,2,4,1,-1],"width":6}"#
    );
}

#[test]
fn encoded_relations_escape_json_strings_like_json_stringify() {
    let relations = [relation(
        "call",
        "a\"b\\c\n\t\u{0001}😀",
        Some("v\"x"),
        None,
        1,
        1,
    )];
    assert_eq!(
        encode_relations_json(&relations),
        r#"{"strings":["v\"x","call","a\"b\\c\n\t\u0001😀"],"tuples":[1,2,-1,1,1,0],"width":6}"#
    );
}
