//! Bounded, AST-aligned chunk construction mirroring `buildAstChunks` in `src/ast-index.js`.

use super::text::{js_trim, truncate_utf16, utf16_len};
use super::{AstChunk, AstLimits, RootBlock};

/// An AST block used while building chunks. Nested children let large declarations split cleanly.
#[derive(Debug, Clone)]
pub(crate) struct Block {
    pub(crate) name: String,
    pub(crate) start_line: u32,
    pub(crate) end_line: u32,
    pub(crate) children: Vec<Block>,
}

/// Port of `splitTextLines`: split on `\r?\n` and drop the empty tail after a final newline.
pub fn split_text_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    let mut lines: Vec<&str> = Vec::new();
    let mut start = 0usize;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            let mut end = index;
            if end > start && bytes[end - 1] == b'\r' {
                end -= 1;
            }
            lines.push(&text[start..end]);
            start = index + 1;
        }
    }
    lines.push(&text[start..]);
    let ends_with_newline = matches!(bytes.last(), Some(b'\r' | b'\n'));
    if matches!(lines.last(), Some(&"")) && ends_with_newline {
        lines.pop();
    }
    lines
}

/// Build chunks from flat root blocks (used by the PowerShell scanner and external callers).
pub fn build_ast_chunks(
    lines: &[&str],
    rel_path: &str,
    root_blocks: &[RootBlock],
    limits: &AstLimits,
) -> Vec<AstChunk> {
    let blocks: Vec<Block> = root_blocks.iter().map(root_block_to_block).collect();
    build_chunks(lines, rel_path, &blocks, limits)
}

fn root_block_to_block<'a>(root: &'a RootBlock) -> Block {
    struct Frame<'a> {
        root: &'a RootBlock,
        next_child: usize,
        children: Vec<Block>,
    }
    let mut stack = vec![Frame {
        root,
        next_child: 0,
        children: Vec::new(),
    }];
    loop {
        let frame = stack.last().expect("root block stack is not empty");
        let next_child = frame.next_child;
        let frame_root = frame.root;
        if next_child < frame_root.children.len() {
            let child: &'a RootBlock = &frame_root.children[next_child];
            stack
                .last_mut()
                .expect("root block stack is not empty")
                .next_child += 1;
            stack.push(Frame {
                root: child,
                next_child: 0,
                children: Vec::new(),
            });
            continue;
        }
        let finished = stack.pop().expect("root block stack is not empty");
        let block = Block {
            name: finished.root.symbol_name.clone().unwrap_or_default(),
            start_line: finished.root.start_line,
            end_line: finished.root.end_line,
            children: finished.children,
        };
        match stack.last_mut() {
            Some(parent) => parent.children.push(block),
            None => return block,
        }
    }
}

/// Build chunks from nested declaration blocks extracted from a Tree-sitter tree.
pub(crate) fn build_chunks(
    lines: &[&str],
    rel_path: &str,
    root_blocks: &[Block],
    limits: &AstLimits,
) -> Vec<AstChunk> {
    if lines.is_empty() {
        return Vec::new();
    }
    let mut builder = ChunkBuilder {
        lines,
        path: rel_path,
        path_chars: utf16_len(rel_path),
        max_chunk_lines: limits.max_chunk_lines,
        max_chunk_chars: limits.max_chunk_chars,
        max_chunks: limits.max_chunks_per_file.max(1),
        chunks: Vec::new(),
        stopped: false,
    };
    builder.emit_all(root_blocks);
    builder.chunks
}

fn decimal_digits(mut value: usize) -> usize {
    let mut digits = 1usize;
    while value >= 10 {
        value /= 10;
        digits += 1;
    }
    digits
}

fn clip_block<'a>(block: &'a Block, line_count: usize) -> Option<Block> {
    struct Frame<'a> {
        block: &'a Block,
        start_line: u32,
        end_line: u32,
        next_child: usize,
        children: Vec<Block>,
    }
    fn enter<'a>(block: &'a Block, line_count: usize) -> Option<Frame<'a>> {
        if block.end_line < 1 || block.start_line as usize > line_count {
            return None;
        }
        let start_line = (line_count as u32).min(block.start_line).max(1);
        let end_line = (line_count as u32).min(block.end_line).max(start_line);
        Some(Frame {
            block,
            start_line,
            end_line,
            next_child: 0,
            children: Vec::new(),
        })
    }
    let mut stack = vec![enter(block, line_count)?];
    loop {
        let frame = stack.last().expect("clip block stack is not empty");
        let child_index = frame.next_child;
        let parent_block = frame.block;
        let child: Option<&'a Block> = parent_block.children.get(child_index);
        if let Some(child) = child {
            stack
                .last_mut()
                .expect("clip block stack is not empty")
                .next_child += 1;
            if let Some(child_frame) = enter(child, line_count) {
                stack.push(child_frame);
            }
            continue;
        }
        let finished = stack.pop().expect("clip block stack is not empty");
        let mut children = finished.children;
        children.sort_by(|a, b| {
            a.start_line
                .cmp(&b.start_line)
                .then_with(|| b.end_line.cmp(&a.end_line))
        });
        let mut clipped = Block {
            name: finished.block.name.clone(),
            start_line: finished.start_line,
            end_line: finished.end_line,
            children,
        };
        match stack.last_mut() {
            Some(parent) => {
                clipped.start_line = parent
                    .end_line
                    .min(clipped.start_line)
                    .max(parent.start_line);
                clipped.end_line = parent
                    .end_line
                    .min(clipped.end_line)
                    .max(clipped.start_line);
                parent.children.push(clipped);
            }
            None => return Some(clipped),
        }
    }
}

struct EmitFrame<'a> {
    block: &'a Block,
    block_name: Option<&'a str>,
    children: Vec<&'a Block>,
    child_index: usize,
    cursor: u32,
}

struct ChunkBuilder<'a> {
    lines: &'a [&'a str],
    path: &'a str,
    path_chars: usize,
    max_chunk_lines: usize,
    max_chunk_chars: usize,
    max_chunks: usize,
    chunks: Vec<AstChunk>,
    stopped: bool,
}

impl ChunkBuilder<'_> {
    fn header_reserve(&self, start_line: usize) -> usize {
        self.path_chars + decimal_digits(start_line) + decimal_digits(self.lines.len()) + 3
    }

    fn fits_chunk(&self, start_line: u32, end_line: u32) -> bool {
        if end_line < start_line {
            return false;
        }
        if (end_line - start_line) as usize + 1 > self.max_chunk_lines {
            return false;
        }
        let start = start_line as usize;
        let end = end_line as usize;
        let mut total = self.path_chars + decimal_digits(start) + decimal_digits(end) + 3;
        for line in start..=end {
            if line > start {
                total += 1;
            }
            let line_text = self.lines.get(line - 1).copied().unwrap_or("");
            total += utf16_len(line_text);
            if total > self.max_chunk_chars {
                return false;
            }
        }
        total <= self.max_chunk_chars
    }

    fn flush_window(
        &mut self,
        window_start: usize,
        window_end: usize,
        body_lines: &mut Vec<String>,
        body_length: &mut usize,
        symbol_name: Option<&str>,
    ) {
        if self.stopped {
            return;
        }
        let body = body_lines.join("\n");
        if !js_trim(&body).is_empty() {
            let mut text = format!("{}:{}-{}\n{}", self.path, window_start, window_end, body);
            if utf16_len(&text) > self.max_chunk_chars {
                let keep = truncate_utf16(&text, self.max_chunk_chars).len();
                text.truncate(keep);
            }
            let chunk_symbol = symbol_name
                .filter(|name| !name.is_empty())
                .map(|name| name.to_string());
            self.chunks.push(AstChunk {
                start_line: window_start as u32,
                end_line: window_end as u32,
                symbol_name: chunk_symbol,
                text,
            });
            if self.chunks.len() >= self.max_chunks {
                self.stopped = true;
            }
        }
        body_lines.clear();
        *body_length = 0;
    }

    fn emit_lines(&mut self, start_line: u32, end_line: u32, symbol_name: Option<&str>) {
        if self.stopped {
            return;
        }
        let line_count = self.lines.len() as u32;
        let start = line_count.min(start_line).max(1);
        let end = line_count.min(end_line).max(start);
        if start > end {
            return;
        }
        let start_usize = start as usize;
        let end_usize = end as usize;
        let reserve = self.header_reserve(start_usize);
        let budget = self.max_chunk_chars.saturating_sub(reserve).max(1);
        let mut window_start = start_usize;
        let mut body_lines: Vec<String> = Vec::new();
        let mut body_length = 0usize;

        let mut line_number = start_usize;
        while line_number <= end_usize && !self.stopped {
            if body_lines.len() >= self.max_chunk_lines {
                self.flush_window(
                    window_start,
                    line_number - 1,
                    &mut body_lines,
                    &mut body_length,
                    symbol_name,
                );
                window_start = line_number;
                if self.stopped {
                    break;
                }
            }
            let raw_line = self.lines.get(line_number - 1).copied().unwrap_or("");
            let mut line = if raw_line.contains('\r') {
                raw_line.replace('\r', "")
            } else {
                raw_line.to_string()
            };
            if utf16_len(&line) > budget {
                let keep = truncate_utf16(&line, budget).len();
                line.truncate(keep);
            }
            let separator = usize::from(!body_lines.is_empty());
            let line_length = utf16_len(&line);
            if !body_lines.is_empty() && body_length + separator + line_length > budget {
                self.flush_window(
                    window_start,
                    line_number - 1,
                    &mut body_lines,
                    &mut body_length,
                    symbol_name,
                );
                window_start = line_number;
                if self.stopped {
                    break;
                }
                if utf16_len(&line) > budget {
                    let keep = truncate_utf16(&line, budget).len();
                    line.truncate(keep);
                }
            }
            body_lines.push(line);
            let pushed_length = utf16_len(body_lines.last().map(String::as_str).unwrap_or(""));
            body_length += usize::from(body_lines.len() > 1) + pushed_length;
            line_number += 1;
            if line_number > end_usize {
                self.flush_window(
                    window_start,
                    end_usize,
                    &mut body_lines,
                    &mut body_length,
                    symbol_name,
                );
                break;
            }
        }
        if !self.stopped && !body_lines.is_empty() {
            self.flush_window(
                window_start,
                end_usize,
                &mut body_lines,
                &mut body_length,
                symbol_name,
            );
        }
    }

    fn prepare_emit_frame<'a>(
        &mut self,
        block: &'a Block,
        fallback_name: Option<&'a str>,
    ) -> Option<EmitFrame<'a>> {
        if self.stopped {
            return None;
        }
        let block_name = if block.name.is_empty() {
            fallback_name
        } else {
            Some(block.name.as_str())
        };
        if self.fits_chunk(block.start_line, block.end_line) {
            self.emit_lines(block.start_line, block.end_line, block_name);
            return None;
        }
        let children: Vec<&'a Block> = block
            .children
            .iter()
            .filter(|child| {
                child.start_line >= block.start_line && child.end_line <= block.end_line
            })
            .collect();
        if children.is_empty() {
            self.emit_lines(block.start_line, block.end_line, block_name);
            return None;
        }
        Some(EmitFrame {
            block,
            block_name,
            children,
            child_index: 0,
            cursor: block.start_line,
        })
    }

    fn emit_block(&mut self, block: &Block, fallback_name: Option<&str>) {
        let Some(first) = self.prepare_emit_frame(block, fallback_name) else {
            return;
        };
        let mut stack = vec![first];
        while !self.stopped {
            let Some(top) = stack.last() else {
                break;
            };
            if top.child_index >= top.children.len() || top.cursor > top.block.end_line {
                let finished = stack.pop().expect("emit block stack is not empty");
                if !self.stopped && finished.cursor <= finished.block.end_line {
                    self.emit_lines(
                        finished.cursor,
                        finished.block.end_line,
                        finished.block_name,
                    );
                }
                continue;
            }
            let child = top.children[top.child_index];
            let block_name = top.block_name;
            let block_end = top.block.end_line;
            let cursor = top.cursor;
            stack
                .last_mut()
                .expect("emit block stack is not empty")
                .child_index += 1;
            let child_start = child.start_line.max(cursor);
            let child_end = child.end_line.min(block_end);
            if child_start > child_end {
                continue;
            }
            if child_start > cursor {
                self.emit_lines(cursor, child_start - 1, block_name);
            }
            if self.stopped {
                break;
            }
            if child_start == child.start_line && child_end == child.end_line {
                stack
                    .last_mut()
                    .expect("emit block stack is not empty")
                    .cursor = cursor.max(child_end.saturating_add(1));
                if let Some(frame) = self.prepare_emit_frame(child, block_name) {
                    stack.push(frame);
                }
            } else {
                let clipped_name = if child.name.is_empty() {
                    block_name
                } else {
                    Some(child.name.as_str())
                };
                self.emit_lines(child_start, child_end, clipped_name);
                stack
                    .last_mut()
                    .expect("emit block stack is not empty")
                    .cursor = cursor.max(child_end.saturating_add(1));
            }
        }
    }

    fn emit_all(&mut self, root_blocks: &[Block]) {
        let line_count = self.lines.len();
        let mut prepared_roots: Vec<Block> = root_blocks
            .iter()
            .filter_map(|block| clip_block(block, line_count))
            .collect();
        prepared_roots.sort_by(|a, b| {
            a.start_line
                .cmp(&b.start_line)
                .then_with(|| b.end_line.cmp(&a.end_line))
        });
        let mut merged_roots: Vec<Block> = Vec::new();
        for block in prepared_roots {
            if let Some(last) = merged_roots.last_mut()
                && block.start_line <= last.end_line
            {
                if block.end_line > last.end_line {
                    last.end_line = block.end_line;
                }
                continue;
            }
            merged_roots.push(block);
        }

        let line_count_u32 = line_count as u32;
        let mut cursor: u32 = 1;
        for root in &merged_roots {
            if self.stopped {
                break;
            }
            let root_start = root.start_line.max(cursor);
            let root_end = root.end_line;
            if root_start > root_end {
                continue;
            }
            if root_start > cursor {
                self.emit_lines(cursor, root_start - 1, None);
            }
            if self.stopped {
                break;
            }
            if root_start == root.start_line {
                self.emit_block(root, None);
            } else {
                let clipped_root = Block {
                    name: root.name.clone(),
                    start_line: root_start,
                    end_line: root_end,
                    children: Vec::new(),
                };
                self.emit_block(&clipped_root, None);
            }
            cursor = cursor.max(root_end.saturating_add(1));
        }
        if !self.stopped && cursor <= line_count_u32 {
            self.emit_lines(cursor, line_count_u32, None);
        }
    }
}
