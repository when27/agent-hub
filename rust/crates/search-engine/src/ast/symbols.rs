//! Tree-sitter declaration discovery and symbol/scope extraction mirroring
//! `describeDeclaration`, `declarationLines`, `extractSymbolsAndBlocks`, and `finalizeSymbols`.

use std::collections::HashSet;
use std::rc::Rc;
use tree_sitter::Node;

use super::chunks::Block;
use super::text::{LineIndex, clean_kind, clean_name, node_end_line, node_text};
use super::{AstLimits, AstSymbol};

const JS_FUNCTION_VALUES: [&str; 3] = [
    "arrow_function",
    "function_expression",
    "generator_function",
];
const JS_NAME_NODE_TYPES: [&str; 4] = [
    "identifier",
    "type_identifier",
    "property_identifier",
    "private_property_identifier",
];

/// A recognized declaration node (port of `describeDeclaration`).
#[derive(Debug, Clone, Copy)]
pub(crate) struct Declaration<'tree> {
    pub(crate) kind: &'static str,
    pub(crate) name_node: Node<'tree>,
    pub(crate) is_class: bool,
    pub(crate) function_like: bool,
    pub(crate) requires_class: bool,
    pub(crate) symbol: bool,
}

/// Lexical scope used to qualify callers and attach child blocks.
#[derive(Debug, Clone)]
pub(crate) struct Scope {
    pub(crate) kind: &'static str,
    pub(crate) name: String,
    pub(crate) qualified_name: String,
    pub(crate) caller: Option<String>,
    pub(crate) nearest_class: Option<String>,
    pub(crate) block: Option<usize>,
}

/// Port of `jsNameNode`.
pub(crate) fn js_name_node<'tree>(node: Node<'tree>) -> Option<Node<'tree>> {
    let name = node.child_by_field_name("name")?;
    if JS_NAME_NODE_TYPES.contains(&name.kind()) {
        Some(name)
    } else {
        None
    }
}

/// Port of `jsFieldNameNode`.
pub(crate) fn js_field_name_node<'tree>(node: Node<'tree>) -> Option<Node<'tree>> {
    let name = node
        .child_by_field_name("name")
        .or_else(|| node.child_by_field_name("property"))?;
    if JS_NAME_NODE_TYPES.contains(&name.kind()) {
        Some(name)
    } else {
        None
    }
}

/// Port of `describeDeclaration`.
pub(crate) fn describe_declaration<'tree>(
    node: Node<'tree>,
    scope: Option<&Scope>,
    family: &str,
) -> Option<Declaration<'tree>> {
    let kind = node.kind();
    if family == "python" {
        if kind == "class_definition" {
            let name_node = node.child_by_field_name("name")?;
            if name_node.kind() != "identifier" {
                return None;
            }
            return Some(Declaration {
                kind: "class",
                name_node,
                is_class: true,
                function_like: false,
                requires_class: false,
                symbol: true,
            });
        }
        if kind == "function_definition" {
            let name_node = node.child_by_field_name("name")?;
            if name_node.kind() != "identifier" {
                return None;
            }
            let is_method = scope.is_some_and(|scope| scope.kind == "class");
            return Some(Declaration {
                kind: if is_method { "method" } else { "function" },
                name_node,
                is_class: false,
                function_like: true,
                requires_class: false,
                symbol: true,
            });
        }
        return None;
    }

    match kind {
        "class_declaration" | "abstract_class_declaration" | "class" => {
            let name_node = js_name_node(node)?;
            Some(Declaration {
                kind: "class",
                name_node,
                is_class: true,
                function_like: false,
                requires_class: false,
                symbol: true,
            })
        }
        "interface_declaration" => {
            let name_node = js_name_node(node)?;
            Some(Declaration {
                kind: "interface",
                name_node,
                is_class: false,
                function_like: false,
                requires_class: false,
                symbol: true,
            })
        }
        "type_alias_declaration" => {
            let name_node = js_name_node(node)?;
            Some(Declaration {
                kind: "type",
                name_node,
                is_class: false,
                function_like: false,
                requires_class: false,
                symbol: true,
            })
        }
        "enum_declaration" => {
            let name_node = js_name_node(node)?;
            Some(Declaration {
                kind: "enum",
                name_node,
                is_class: false,
                function_like: false,
                requires_class: false,
                symbol: true,
            })
        }
        "internal_module" | "module" => {
            let name_node = js_name_node(node)?;
            if name_node.kind() == "string" {
                return None;
            }
            Some(Declaration {
                kind: "namespace",
                name_node,
                is_class: false,
                function_like: false,
                requires_class: false,
                symbol: true,
            })
        }
        "function_declaration" | "generator_function_declaration" | "function_signature" => {
            let name_node = js_name_node(node)?;
            Some(Declaration {
                kind: "function",
                name_node,
                is_class: false,
                function_like: true,
                requires_class: false,
                symbol: true,
            })
        }
        "method_definition" => {
            let name_node = js_name_node(node)?;
            let class_member = node
                .parent()
                .is_some_and(|parent| parent.kind() == "class_body");
            Some(Declaration {
                kind: "method",
                name_node,
                is_class: false,
                function_like: true,
                requires_class: class_member,
                symbol: class_member,
            })
        }
        "field_definition" | "public_field_definition" => {
            let name_node = js_field_name_node(node)?;
            let value_node = node.child_by_field_name("value")?;
            if !JS_FUNCTION_VALUES.contains(&value_node.kind()) {
                return None;
            }
            let class_member = node
                .parent()
                .is_some_and(|parent| parent.kind() == "class_body");
            Some(Declaration {
                kind: "method",
                name_node,
                is_class: false,
                function_like: true,
                requires_class: class_member,
                symbol: class_member,
            })
        }
        "variable_declarator" => {
            let value_node = node.child_by_field_name("value")?;
            if !JS_FUNCTION_VALUES.contains(&value_node.kind()) {
                return None;
            }
            let name_node = node.child_by_field_name("name")?;
            if name_node.kind() != "identifier" {
                return None;
            }
            Some(Declaration {
                kind: "function",
                name_node,
                is_class: false,
                function_like: true,
                requires_class: false,
                symbol: true,
            })
        }
        _ => None,
    }
}

/// Port of `declarationLines`.
fn declaration_lines(node: Node<'_>, family: &str) -> (u32, u32) {
    let mut wrapper: Option<Node<'_>> = None;
    if family == "python" {
        if let Some(parent) = node.parent()
            && parent.kind() == "decorated_definition"
        {
            wrapper = Some(parent);
        }
    } else if let Some(parent) = node.parent() {
        if parent.kind() == "export_statement" {
            if let Some(declaration) = parent.child_by_field_name("declaration")
                && declaration.id() == node.id()
            {
                wrapper = Some(parent);
            }
        } else if parent.kind() == "ambient_declaration" {
            wrapper = Some(parent);
        }
    }
    let mut start_line = match wrapper {
        Some(wrapper_node) => wrapper_node.start_position().row as u32 + 1,
        None => node.start_position().row as u32 + 1,
    };
    let end_line = start_line.max(node_end_line(wrapper.unwrap_or(node)));
    if wrapper.is_none() {
        let mut previous = node.prev_named_sibling();
        let mut decorator_start_line: Option<u32> = None;
        while let Some(sibling) = previous {
            if sibling.kind() != "decorator" {
                break;
            }
            decorator_start_line = Some(sibling.start_position().row as u32 + 1);
            previous = sibling.prev_named_sibling();
        }
        if let Some(decorator_line) = decorator_start_line {
            start_line = start_line.min(decorator_line);
        }
    }
    (start_line, start_line.max(end_line))
}

/// Port of `makeScope`.
pub(crate) fn make_scope(parent: Option<&Scope>, desc: &Declaration<'_>, name: &str) -> Scope {
    let qualified_name = match parent {
        Some(parent) => format!("{}.{}", parent.qualified_name, name),
        None => name.to_string(),
    };
    let nearest_class = if desc.is_class {
        Some(name.to_string())
    } else {
        parent.and_then(|parent| parent.nearest_class.clone())
    };
    let caller = if desc.function_like {
        Some(qualified_name.clone())
    } else {
        parent.and_then(|parent| parent.caller.clone())
    };
    Scope {
        kind: desc.kind,
        name: name.to_string(),
        qualified_name,
        caller,
        nearest_class,
        block: None,
    }
}

/// Port of `symbolContainer`.
fn symbol_container<'a>(desc: &Declaration<'_>, scope: Option<&'a Scope>) -> &'a str {
    if desc.kind == "method" {
        scope
            .and_then(|scope| scope.nearest_class.as_deref())
            .unwrap_or("")
    } else {
        scope.map_or("", |scope| scope.name.as_str())
    }
}

struct BlockNode {
    name: String,
    start_line: u32,
    end_line: u32,
    children: Vec<usize>,
}

struct BlockArena {
    nodes: Vec<BlockNode>,
    roots: Vec<usize>,
}

impl BlockArena {
    fn new() -> Self {
        Self {
            nodes: Vec::new(),
            roots: Vec::new(),
        }
    }

    fn push(
        &mut self,
        parent: Option<usize>,
        name: String,
        start_line: u32,
        end_line: u32,
    ) -> usize {
        let index = self.nodes.len();
        self.nodes.push(BlockNode {
            name,
            start_line,
            end_line,
            children: Vec::new(),
        });
        match parent {
            Some(parent_index) => self.nodes[parent_index].children.push(index),
            None => self.roots.push(index),
        }
        index
    }

    fn into_blocks(self) -> Vec<Block> {
        let Self { nodes, roots } = self;
        let mut built: Vec<Option<Block>> = (0..nodes.len()).map(|_| None).collect();
        let mut blocks = Vec::with_capacity(roots.len());
        let mut stack: Vec<(usize, bool)> = Vec::new();
        for root in roots {
            stack.push((root, false));
            while let Some((index, expanded)) = stack.pop() {
                if expanded {
                    let node = &nodes[index];
                    let children = node
                        .children
                        .iter()
                        .map(|&child| built[child].take().expect("child block was built"))
                        .collect();
                    built[index] = Some(Block {
                        name: node.name.clone(),
                        start_line: node.start_line,
                        end_line: node.end_line,
                        children,
                    });
                } else {
                    stack.push((index, true));
                    for &child in nodes[index].children.iter().rev() {
                        stack.push((child, false));
                    }
                }
            }
            blocks.push(built[root].take().expect("root block was built"));
        }
        blocks
    }
}

struct SymbolVisitor<'a> {
    source: &'a str,
    family: &'a str,
    index: &'a LineIndex,
    limits: &'a AstLimits,
    raw_limit: usize,
    raw_symbols: Vec<AstSymbol>,
    arena: BlockArena,
    stopped: bool,
}

impl SymbolVisitor<'_> {
    fn visit(&mut self, node: Node<'_>, scope: Option<&Scope>) {
        let mut stack: Vec<(Node<'_>, Option<Rc<Scope>>)> =
            vec![(node, scope.map(|value| Rc::new(value.clone())))];
        while let Some((node, current_scope)) = stack.pop() {
            if self.stopped {
                break;
            }
            let scope_ref = current_scope.as_deref();
            let created_scope: Option<Scope>;
            if let Some(desc) = describe_declaration(node, scope_ref, self.family) {
                let raw_name = node_text(self.source, desc.name_node);
                let name = clean_name(raw_name, self.limits.max_name_length);
                let can_emit = desc.symbol
                    && !name.is_empty()
                    && (!desc.requires_class
                        || scope_ref.is_some_and(|scope| scope.nearest_class.is_some()))
                    && self.raw_symbols.len() < self.raw_limit;
                if can_emit {
                    let (raw_start, raw_end) = declaration_lines(node, self.family);
                    let (line, column) = self.index.start_line_column(self.source, desc.name_node);
                    let start_line = 1u32.max(raw_start.min(line));
                    let end_line = line.max(raw_end);
                    let container = clean_name(
                        symbol_container(&desc, scope_ref),
                        self.limits.max_name_length,
                    );
                    self.raw_symbols.push(AstSymbol {
                        name: name.clone(),
                        kind: clean_kind(desc.kind),
                        line,
                        column,
                        start_line,
                        end_line,
                        container: if container.is_empty() {
                            None
                        } else {
                            Some(container)
                        },
                    });
                    let parent_block = scope_ref.and_then(|scope| scope.block);
                    let block_index =
                        self.arena
                            .push(parent_block, name.clone(), start_line, end_line);
                    let mut new_scope = make_scope(scope_ref, &desc, &name);
                    new_scope.block = Some(block_index);
                    if self.raw_symbols.len() >= self.raw_limit {
                        self.stopped = true;
                    }
                    created_scope = Some(new_scope);
                } else if (desc.function_like || desc.is_class) && !name.is_empty() {
                    let mut new_scope = make_scope(scope_ref, &desc, &name);
                    new_scope.block = scope_ref.and_then(|scope| scope.block);
                    created_scope = Some(new_scope);
                } else {
                    created_scope = None;
                }
            } else {
                created_scope = None;
            }
            if self.stopped {
                break;
            }
            let child_scope: Option<Rc<Scope>> = match created_scope {
                Some(scope) => Some(Rc::new(scope)),
                None => current_scope,
            };
            let child_count = node.named_child_count();
            for child_index in (0..child_count).rev() {
                if let Some(child) = node.named_child(child_index) {
                    stack.push((child, child_scope.clone()));
                }
            }
        }
    }
}

/// Port of `extractSymbolsAndBlocks`: returns finalized symbols and nested declaration blocks.
pub(crate) fn extract_symbols_and_blocks(
    root: Node<'_>,
    source: &str,
    family: &str,
    index: &LineIndex,
    limits: &AstLimits,
) -> (Vec<AstSymbol>, Vec<Block>) {
    let raw_limit = limits.max_symbols_per_file.max(1) * 2;
    let mut visitor = SymbolVisitor {
        source,
        family,
        index,
        limits,
        raw_limit,
        raw_symbols: Vec::new(),
        arena: BlockArena::new(),
        stopped: false,
    };
    visitor.visit(root, None);
    let symbols = finalize_symbols(visitor.raw_symbols, limits);
    let root_blocks = visitor.arena.into_blocks();
    (symbols, root_blocks)
}

/// Port of `finalizeSymbols`: deduplicate in discovery order, sort, then cap.
fn finalize_symbols(raw_symbols: Vec<AstSymbol>, limits: &AstLimits) -> Vec<AstSymbol> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut unique: Vec<AstSymbol> = Vec::new();
    for symbol in raw_symbols {
        let key = format!(
            "{}:{}:{}:{}",
            symbol.line,
            symbol.column,
            symbol.container.as_deref().unwrap_or(""),
            symbol.name
        );
        if seen.insert(key) {
            unique.push(symbol);
        }
    }
    unique.sort_by(|a, b| {
        a.line
            .cmp(&b.line)
            .then_with(|| a.column.cmp(&b.column))
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.name.cmp(&b.name))
    });
    unique.truncate(limits.max_symbols_per_file);
    unique
}
