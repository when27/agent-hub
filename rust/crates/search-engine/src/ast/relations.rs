//! Import, call, and reference relation extraction mirroring `extractRelations` in
//! `src/ast-index.js`.

use std::collections::HashSet;
use std::rc::Rc;
use tree_sitter::Node;

use super::symbols::{Scope, describe_declaration, js_field_name_node, js_name_node, make_scope};
use super::text::{LineIndex, clean_relation_target, node_text, utf16_len};
use super::{AstLimits, AstRelation};

const OWN_RECEIVERS: [&str; 4] = ["this", "super", "self", "cls"];

fn kind_order(kind: &str) -> u8 {
    match kind {
        "import" => 0,
        "call" => 1,
        "reference" => 2,
        _ => 3,
    }
}

/// Port of `stringLiteralContent`.
fn string_literal_content(source: &str, node: Node<'_>) -> Option<String> {
    if node.kind() != "string" {
        return None;
    }
    let text = node_text(source, node);
    if utf16_len(text) >= 6 && text.len() >= 6 {
        if text.starts_with("\"\"\"") && text.ends_with("\"\"\"") {
            return Some(text[3..text.len() - 3].to_string());
        }
        if text.starts_with("'''") && text.ends_with("'''") {
            return Some(text[3..text.len() - 3].to_string());
        }
    }
    if utf16_len(text) < 2 {
        return None;
    }
    let first = text.chars().next()?;
    let last = text.chars().last()?;
    let quote = |ch: char| matches!(ch, '"' | '\'' | '`');
    if quote(first) && first == last {
        let inner_start = first.len_utf8();
        let inner_end = text.len() - last.len_utf8();
        if inner_start > inner_end {
            return None;
        }
        let inner = &text[inner_start..inner_end];
        if first == '`' && inner.contains("${") {
            return None;
        }
        return Some(inner.to_string());
    }
    None
}

/// Port of `firstCallStringArgument`.
fn first_call_string_argument(call_node: Node<'_>) -> Option<Node<'_>> {
    let arguments = call_node.child_by_field_name("arguments").or_else(|| {
        (0..call_node.named_child_count())
            .filter_map(|index| call_node.named_child(index))
            .find(|child| child.kind() == "arguments")
    })?;
    let first = arguments.named_child(0)?;
    if first.kind() == "string" {
        Some(first)
    } else {
        None
    }
}

/// Port of `jsCallTargetNode`.
fn js_call_target_node<'tree>(callee: Node<'tree>) -> Option<Node<'tree>> {
    match callee.kind() {
        "identifier" | "type_identifier" => Some(callee),
        "member_expression" => {
            let property = callee.child_by_field_name("property")?;
            if matches!(
                property.kind(),
                "property_identifier" | "private_property_identifier" | "identifier"
            ) {
                Some(property)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Port of `pythonCallTargetNode`.
fn python_call_target_node<'tree>(callee: Node<'tree>) -> Option<Node<'tree>> {
    match callee.kind() {
        "identifier" => Some(callee),
        "attribute" => {
            let attribute = callee.child_by_field_name("attribute")?;
            if attribute.kind() == "identifier" {
                Some(attribute)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Port of `callReceiver`: what a call is made on.
fn call_receiver(source: &str, callee: Node<'_>) -> String {
    if callee.kind() != "member_expression" && callee.kind() != "attribute" {
        return String::new();
    }
    let Some(object) = callee.child_by_field_name("object") else {
        return "?".to_string();
    };
    let object_text = node_text(source, object);
    if utf16_len(object_text) > 60 {
        return "?".to_string();
    }
    if OWN_RECEIVERS.contains(&object_text) {
        return "this".to_string();
    }
    if object.kind() == "identifier" {
        return object_text.to_string();
    }
    "?".to_string()
}

/// Port of `markJsPattern`.
fn mark_js_pattern(node: Node<'_>, skip_ids: &mut HashSet<usize>) {
    let mut stack = vec![node];
    while let Some(current) = stack.pop() {
        match current.kind() {
            "identifier"
            | "shorthand_property_identifier_pattern"
            | "shorthand_property_identifier" => {
                skip_ids.insert(current.id());
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(left) = current
                    .child_by_field_name("left")
                    .or_else(|| current.child_by_field_name("name"))
                {
                    stack.push(left);
                }
            }
            "pair_pattern" => {
                if let Some(value) = current.child_by_field_name("value") {
                    stack.push(value);
                }
            }
            "required_parameter" | "optional_parameter" => {
                if let Some(pattern) = current.child_by_field_name("pattern") {
                    stack.push(pattern);
                }
            }
            "rest_pattern" | "array_pattern" | "object_pattern" | "parenthesized_pattern" => {
                let child_count = current.named_child_count();
                for child_index in (0..child_count).rev() {
                    if let Some(child) = current.named_child(child_index) {
                        stack.push(child);
                    }
                }
            }
            _ => {}
        }
    }
}

/// Port of `markJsFormalParameters`.
fn mark_js_formal_parameters(node: Node<'_>, skip_ids: &mut HashSet<usize>) {
    let mut stack: Vec<Node<'_>> = Vec::new();
    let child_count = node.named_child_count();
    for child_index in (0..child_count).rev() {
        if let Some(child) = node.named_child(child_index) {
            stack.push(child);
        }
    }
    while let Some(child) = stack.pop() {
        if matches!(child.kind(), "required_parameter" | "optional_parameter") {
            if let Some(pattern) = child.child_by_field_name("pattern") {
                mark_js_pattern(pattern, skip_ids);
            }
        } else {
            mark_js_pattern(child, skip_ids);
        }
    }
}

/// Port of `markPythonParameter`.
fn mark_python_parameter(node: Node<'_>, skip_ids: &mut HashSet<usize>) {
    let mut stack = vec![node];
    while let Some(current) = stack.pop() {
        match current.kind() {
            "identifier" => {
                skip_ids.insert(current.id());
            }
            "default_parameter" | "typed_default_parameter" => {
                if let Some(name) = current.child_by_field_name("name") {
                    stack.push(name);
                }
            }
            "typed_parameter" => {
                let name = current.child_by_field_name("name").or_else(|| {
                    (0..current.named_child_count())
                        .filter_map(|index| current.named_child(index))
                        .find(|child| child.kind() == "identifier")
                });
                if let Some(name) = name
                    && name.kind() == "identifier"
                {
                    skip_ids.insert(name.id());
                }
            }
            "list_splat_pattern"
            | "dictionary_splat_pattern"
            | "tuple_pattern"
            | "list_pattern"
            | "pattern_list" => {
                let child_count = current.named_child_count();
                for child_index in (0..child_count).rev() {
                    if let Some(child) = current.named_child(child_index) {
                        stack.push(child);
                    }
                }
            }
            _ => {}
        }
    }
}

fn push_named_children<'tree>(
    stack: &mut Vec<(Node<'tree>, Option<Rc<Scope>>)>,
    node: Node<'tree>,
    scope: Option<Rc<Scope>>,
) {
    let child_count = node.named_child_count();
    for child_index in (0..child_count).rev() {
        if let Some(child) = node.named_child(child_index) {
            stack.push((child, scope.clone()));
        }
    }
}

/// Port of `isJsReferenceNode`.
fn is_js_reference_node(node: Node<'_>, skip_ids: &HashSet<usize>) -> bool {
    if skip_ids.contains(&node.id()) {
        return false;
    }
    match node.kind() {
        "identifier" | "type_identifier" => !node
            .parent()
            .is_some_and(|parent| parent.kind() == "jsx_closing_element"),
        "property_identifier" | "private_property_identifier" => {
            node.parent().is_some_and(|parent| {
                parent.kind() == "member_expression"
                    && parent
                        .child_by_field_name("property")
                        .is_some_and(|property| property.id() == node.id())
            })
        }
        "shorthand_property_identifier" => true,
        _ => false,
    }
}

/// Port of `isPythonReferenceNode`.
fn is_python_reference_node(node: Node<'_>, skip_ids: &HashSet<usize>) -> bool {
    if skip_ids.contains(&node.id()) {
        return false;
    }
    if node.kind() != "identifier" {
        return false;
    }
    if let Some(parent) = node.parent()
        && parent.kind() == "keyword_argument"
        && parent
            .child_by_field_name("name")
            .is_some_and(|name| name.id() == node.id())
    {
        return false;
    }
    true
}

struct RelationCollector<'a> {
    source: &'a str,
    family: &'a str,
    index: &'a LineIndex,
    limits: &'a AstLimits,
    max_relations: usize,
    imports: Vec<AstRelation>,
    usages: Vec<AstRelation>,
    import_keys: HashSet<String>,
    usage_keys: HashSet<String>,
    skip_ids: HashSet<usize>,
}

impl RelationCollector<'_> {
    fn caller_for(scope: Option<&Scope>, max_length: usize) -> Option<String> {
        scope
            .and_then(|scope| scope.caller.as_deref())
            .map(|caller| clean_relation_target(caller, max_length))
            .filter(|caller| !caller.is_empty())
    }

    /// Port of `addImport`.
    fn add_import(&mut self, target_text: &str, position_node: Node<'_>, scope: Option<&Scope>) {
        if self.imports.len() >= self.max_relations {
            return;
        }
        let target = clean_relation_target(target_text, self.limits.max_import_target_length);
        if target.is_empty() {
            return;
        }
        let (line, column) = self.index.start_line_column(self.source, position_node);
        let caller = Self::caller_for(scope, self.limits.max_caller_length);
        let key = format!(
            "import\0{}\0{}\0{}\0{}",
            target,
            caller.as_deref().unwrap_or(""),
            line,
            column
        );
        if !self.import_keys.insert(key) {
            return;
        }
        self.imports.push(AstRelation {
            kind: "import".to_string(),
            target,
            via: None,
            caller,
            line,
            column,
        });
    }

    /// Port of `addUsage`.
    fn add_usage(
        &mut self,
        kind: &str,
        target_node: Node<'_>,
        scope: Option<&Scope>,
        via: Option<&str>,
    ) {
        if self.usages.len() >= self.max_relations {
            return;
        }
        let target = clean_relation_target(
            node_text(self.source, target_node),
            self.limits.max_name_length,
        );
        if target.is_empty() {
            return;
        }
        let (line, column) = self.index.start_line_column(self.source, target_node);
        let caller = Self::caller_for(scope, self.limits.max_caller_length);
        let key = format!(
            "{}\0{}\0{}\0{}\0{}",
            kind,
            target,
            caller.as_deref().unwrap_or(""),
            line,
            column
        );
        if !self.usage_keys.insert(key) {
            return;
        }
        self.usages.push(AstRelation {
            kind: kind.to_string(),
            target,
            via: via.map(|value| value.to_string()),
            caller,
            line,
            column,
        });
    }

    /// Port of `emitJsImportStatement`.
    fn emit_js_import_statement(&mut self, node: Node<'_>, scope: Option<&Scope>) {
        if let Some(source_node) = node.child_by_field_name("source") {
            if let Some(content) = string_literal_content(self.source, source_node) {
                self.add_import(&content, source_node, scope);
            }
            return;
        }
        let require_clause = (0..node.named_child_count())
            .filter_map(|index| node.named_child(index))
            .find(|child| child.kind() == "import_require_clause");
        let Some(require_clause) = require_clause else {
            return;
        };
        let string_node = (0..require_clause.named_child_count())
            .filter_map(|index| require_clause.named_child(index))
            .find(|child| child.kind() == "string");
        if let Some(string_node) = string_node
            && let Some(content) = string_literal_content(self.source, string_node)
        {
            self.add_import(&content, string_node, scope);
        }
    }

    /// Port of `emitPythonImports`.
    fn emit_python_imports(&mut self, node: Node<'_>, scope: Option<&Scope>) {
        if node.kind() == "import_statement" {
            let child_count = node.named_child_count();
            for child_index in 0..child_count {
                let Some(child) = node.named_child(child_index) else {
                    continue;
                };
                let module_node = match child.kind() {
                    "dotted_name" | "identifier" => Some(child),
                    "aliased_import" => child.child_by_field_name("name"),
                    _ => None,
                };
                if let Some(module_node) = module_node {
                    let module_text = node_text(self.source, module_node).to_string();
                    self.add_import(&module_text, module_node, scope);
                }
            }
            return;
        }
        if node.kind() == "import_from_statement" || node.kind() == "future_import_statement" {
            if let Some(module_node) = node.child_by_field_name("module_name") {
                let module_text = node_text(self.source, module_node).to_string();
                self.add_import(&module_text, module_node, scope);
            } else if node.kind() == "future_import_statement" {
                let first_identifier = (0..node.named_child_count())
                    .filter_map(|index| node.named_child(index))
                    .find(|child| matches!(child.kind(), "dotted_name" | "identifier"));
                if let Some(first_identifier) = first_identifier {
                    let identifier_text = node_text(self.source, first_identifier).to_string();
                    self.add_import(&identifier_text, first_identifier, scope);
                }
            }
        }
    }

    /// Port of the recursive `visit` closure in `extractRelations`.
    fn visit(&mut self, node: Node<'_>, scope: Option<&Scope>) {
        let mut stack: Vec<(Node<'_>, Option<Rc<Scope>>)> =
            vec![(node, scope.map(|value| Rc::new(value.clone())))];
        while let Some((node, current_scope)) = stack.pop() {
            let scope_ref = current_scope.as_deref();
            if self.family == "python" {
                if matches!(
                    node.kind(),
                    "import_statement" | "import_from_statement" | "future_import_statement"
                ) {
                    self.emit_python_imports(node, scope_ref);
                    continue;
                }
            } else if node.kind() == "import_statement" {
                self.emit_js_import_statement(node, scope_ref);
                continue;
            } else if node.kind() == "export_statement" {
                let source_node = node.child_by_field_name("source");
                let declaration = node.child_by_field_name("declaration");
                let mut visit_children = true;
                if let Some(source_node) = source_node {
                    if let Some(content) = string_literal_content(self.source, source_node) {
                        self.add_import(&content, source_node, scope_ref);
                    }
                    if declaration.is_none() {
                        visit_children = false;
                    }
                }
                if visit_children {
                    push_named_children(&mut stack, node, current_scope.clone());
                }
                continue;
            }

            let created_scope: Option<Scope>;
            if let Some(desc) = describe_declaration(node, scope_ref, self.family) {
                let name = clean_relation_target(
                    node_text(self.source, desc.name_node),
                    self.limits.max_name_length,
                );
                if name.is_empty() {
                    created_scope = None;
                } else {
                    self.skip_ids.insert(desc.name_node.id());
                    created_scope = Some(make_scope(scope_ref, &desc, &name));
                }
            } else {
                created_scope = None;
            }

            if self.family == "js" {
                match node.kind() {
                    "formal_parameters" => mark_js_formal_parameters(node, &mut self.skip_ids),
                    "variable_declarator" => {
                        if let Some(name_node) = node.child_by_field_name("name")
                            && !self.skip_ids.contains(&name_node.id())
                        {
                            mark_js_pattern(name_node, &mut self.skip_ids);
                        }
                    }
                    "field_definition" | "public_field_definition" => {
                        if let Some(name_node) = js_field_name_node(node) {
                            self.skip_ids.insert(name_node.id());
                        }
                    }
                    "method_definition" => {
                        if let Some(name_node) = js_name_node(node) {
                            self.skip_ids.insert(name_node.id());
                        }
                    }
                    "method_signature" | "abstract_method_signature" | "property_signature" => {
                        if let Some(name_node) = js_name_node(node) {
                            self.skip_ids.insert(name_node.id());
                        }
                    }
                    "catch_clause" => {
                        if let Some(parameter) = node.child_by_field_name("parameter") {
                            mark_js_pattern(parameter, &mut self.skip_ids);
                        }
                    }
                    "type_parameter" => {
                        if let Some(name_node) = node.child_by_field_name("name") {
                            self.skip_ids.insert(name_node.id());
                        }
                    }
                    _ => {}
                }
            } else if self.family == "python" {
                match node.kind() {
                    "parameters" => {
                        let child_count = node.named_child_count();
                        for child_index in 0..child_count {
                            if let Some(child) = node.named_child(child_index) {
                                mark_python_parameter(child, &mut self.skip_ids);
                            }
                        }
                    }
                    "type_parameter" => {
                        if let Some(name_node) = node.child_by_field_name("name") {
                            self.skip_ids.insert(name_node.id());
                        }
                    }
                    _ => {}
                }
            }

            if self.family == "js" && matches!(node.kind(), "call_expression" | "new_expression") {
                let primary_field = if node.kind() == "new_expression" {
                    "constructor"
                } else {
                    "function"
                };
                let callee = node
                    .child_by_field_name(primary_field)
                    .or_else(|| node.child_by_field_name("function"));
                if node.kind() == "call_expression"
                    && let Some(callee) = callee
                {
                    let is_require = callee.kind() == "identifier"
                        && node_text(self.source, callee) == "require";
                    let is_dynamic_import = callee.kind() == "import";
                    if is_require || is_dynamic_import {
                        self.skip_ids.insert(callee.id());
                        if let Some(string_node) = first_call_string_argument(node)
                            && let Some(content) = string_literal_content(self.source, string_node)
                        {
                            self.add_import(&content, string_node, scope_ref);
                            continue;
                        }
                        push_named_children(&mut stack, node, current_scope.clone());
                        continue;
                    }
                }
                if let Some(callee) = callee
                    && let Some(target_node) = js_call_target_node(callee)
                {
                    self.skip_ids.insert(target_node.id());
                    let receiver = call_receiver(self.source, callee);
                    self.add_usage("call", target_node, scope_ref, Some(&receiver));
                }
                push_named_children(&mut stack, node, current_scope.clone());
                continue;
            }

            if self.family == "python" && node.kind() == "call" {
                let callee = node.child_by_field_name("function");
                if let Some(callee) = callee
                    && let Some(target_node) = python_call_target_node(callee)
                {
                    self.skip_ids.insert(target_node.id());
                    let receiver = call_receiver(self.source, callee);
                    self.add_usage("call", target_node, scope_ref, Some(&receiver));
                }
                push_named_children(&mut stack, node, current_scope.clone());
                continue;
            }

            if (self.family == "js" && is_js_reference_node(node, &self.skip_ids))
                || (self.family == "python" && is_python_reference_node(node, &self.skip_ids))
            {
                self.add_usage("reference", node, scope_ref, None);
            } else if self.family == "js" && node.kind() == "meta_property" {
                let mut first_non_comment: Option<Node<'_>> = None;
                let mut meta_node: Option<Node<'_>> = None;
                for child_index in 0..node.child_count() {
                    let Some(child) = node.child(child_index) else {
                        continue;
                    };
                    if child.kind() == "comment" {
                        continue;
                    }
                    if first_non_comment.is_none() {
                        first_non_comment = Some(child);
                    }
                    if node_text(self.source, child) == "meta" {
                        meta_node = Some(child);
                        break;
                    }
                }
                if first_non_comment.is_some_and(|first| node_text(self.source, first) == "import")
                    && let Some(meta_node) = meta_node
                {
                    self.add_usage("reference", meta_node, scope_ref, None);
                }
            }

            let next_scope = match created_scope {
                Some(created) => Some(Rc::new(created)),
                None => current_scope,
            };
            push_named_children(&mut stack, node, next_scope);
        }
    }

    /// Port of the final import/usage merge, cap, and sort.
    fn finish(self) -> Vec<AstRelation> {
        let RelationCollector {
            max_relations,
            imports,
            usages,
            ..
        } = self;
        let mut combined: Vec<AstRelation> = imports.into_iter().take(max_relations).collect();
        let remaining = max_relations.saturating_sub(combined.len());
        combined.extend(usages.into_iter().take(remaining));
        combined.sort_by(|a, b| {
            a.line
                .cmp(&b.line)
                .then_with(|| a.column.cmp(&b.column))
                .then_with(|| kind_order(&a.kind).cmp(&kind_order(&b.kind)))
                .then_with(|| a.target.cmp(&b.target))
        });
        combined
    }
}

/// Extract imports, calls, and references from a parsed tree.
pub(crate) fn extract_relations(
    root: Node<'_>,
    source: &str,
    family: &str,
    index: &LineIndex,
    limits: &AstLimits,
) -> Vec<AstRelation> {
    let max_relations = limits.max_relations_per_file.max(1);
    let mut collector = RelationCollector {
        source,
        family,
        index,
        limits,
        max_relations,
        imports: Vec::new(),
        usages: Vec::new(),
        import_keys: HashSet::new(),
        usage_keys: HashSet::new(),
        skip_ids: HashSet::new(),
    };
    collector.visit(root, None);
    collector.finish()
}
