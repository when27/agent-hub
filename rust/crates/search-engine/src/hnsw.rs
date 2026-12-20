#![forbid(unsafe_code)]

//! Native port of `src/hnsw.js`: deterministic layered graph build,
//! JSON adjacency persistence and greedy best-first candidate search.

use crate::ScoredIndex;
use rayon::prelude::*;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

const DEGREE: usize = 10;
const CONSTRUCTION_WIDTH: usize = 48;
const MAX_LEVEL: usize = 8;
const MIN_SEARCH_WIDTH: usize = 112;
const PARALLEL_COSINE_THRESHOLD: usize = 1024;

#[derive(Clone, Copy)]
struct Candidate {
    id: u32,
    score: f64,
}

struct HnswGraph {
    dim: usize,
    links: Vec<Vec<Vec<u32>>>,
    entry: Option<usize>,
    marks: Vec<u32>,
    generation: u32,
}

impl HnswGraph {
    fn new(dim: usize, count: usize) -> Self {
        Self {
            dim,
            links: Vec::with_capacity(count),
            entry: None,
            marks: vec![0; count],
            generation: 0,
        }
    }

    fn from_links(dim: usize, count: usize, links: Vec<Vec<Vec<u32>>>) -> Self {
        let mut entry: Option<usize> = None;
        for (index, levels) in links.iter().enumerate() {
            match entry {
                Some(current) if levels.len() <= links[current].len() => {}
                _ => entry = Some(index),
            }
        }
        Self {
            dim,
            links,
            entry,
            marks: vec![0; count],
            generation: 0,
        }
    }

    fn score(&self, vectors: &[f32], query: &[f32], id: u32) -> f64 {
        let start = id as usize * self.dim;
        dot_product(query, &vectors[start..start + self.dim])
    }

    // Best-first expansion. Upper layers use width one for greedy descent.
    fn layer(
        &mut self,
        vectors: &[f32],
        query: &[f32],
        start: u32,
        level: usize,
        width: usize,
    ) -> Vec<Candidate> {
        self.generation = self.generation.wrapping_add(1);
        if self.generation == 0 {
            self.marks.fill(0);
            self.generation = 1;
        }
        let generation = self.generation;
        self.marks[start as usize] = generation;
        let start_score = self.score(vectors, query, start);
        let mut best = vec![Candidate {
            id: start,
            score: start_score,
        }];
        let mut frontier = best.clone();
        while let Some(current) = frontier.pop() {
            if best.len() == width && current.score < best[best.len() - 1].score {
                break;
            }
            let neighbors = self.links[current.id as usize]
                .get(level)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            for &id in neighbors {
                if self.marks[id as usize] == generation {
                    continue;
                }
                self.marks[id as usize] = generation;
                let score = self.score(vectors, query, id);
                if best.len() == width && score <= best[best.len() - 1].score {
                    continue;
                }
                let candidate = Candidate { id, score };
                let best_position = best
                    .iter()
                    .position(|item| score > item.score)
                    .unwrap_or(best.len());
                best.insert(best_position, candidate);
                if best.len() > width {
                    best.pop();
                }
                let frontier_position = frontier
                    .iter()
                    .position(|item| score < item.score)
                    .unwrap_or(frontier.len());
                frontier.insert(frontier_position, candidate);
            }
        }
        best
    }

    fn insert(&mut self, vectors: &[f32], id: usize) {
        // Deterministic geometric level selection makes independent rebuilds repeatable.
        let level = deterministic_level(id);
        self.links.push(vec![Vec::new(); level + 1]);
        let query_start = id * self.dim;
        let query = &vectors[query_start..query_start + self.dim];
        let mut cursor = self.entry;
        let top = match cursor {
            Some(current) => self.links[current].len() as isize - 1,
            None => -1,
        };
        let mut current_level = top;
        while current_level >= 0 {
            let level_index = current_level as usize;
            let width = if level_index > level {
                1
            } else {
                CONSTRUCTION_WIDTH
            };
            let start = cursor.expect("entry exists while layers exist") as u32;
            let neighbors = self.layer(vectors, query, start, level_index, width);
            cursor = Some(neighbors[0].id as usize);
            if level_index <= level {
                let cap = if level_index == 0 { DEGREE * 2 } else { DEGREE };
                for candidate in neighbors.iter().take(DEGREE) {
                    let other = candidate.id as usize;
                    self.links[id][level_index].push(candidate.id);
                    self.links[other][level_index].push(id as u32);
                    if self.links[other][level_index].len() > cap {
                        let center_start = other * self.dim;
                        let center = &vectors[center_start..center_start + self.dim];
                        let reverse = &mut self.links[other][level_index];
                        let mut scored: Vec<(u32, f64)> = reverse
                            .iter()
                            .map(|&neighbor| {
                                let start = neighbor as usize * self.dim;
                                let score = dot_product(center, &vectors[start..start + self.dim]);
                                (neighbor, score)
                            })
                            .collect();
                        scored.sort_by(|left, right| {
                            right.1.partial_cmp(&left.1).unwrap_or(Ordering::Equal)
                        });
                        reverse.clear();
                        reverse.extend(scored.into_iter().take(cap).map(|(neighbor, _)| neighbor));
                    }
                }
            }
            current_level -= 1;
        }
        if top < level as isize {
            self.entry = Some(id);
        }
    }

    fn candidates(&mut self, vectors: &[f32], query: &[f32], limit: usize) -> Vec<u32> {
        let Some(entry) = self.entry else {
            return Vec::new();
        };
        let mut cursor = entry as u32;
        let mut current_level = self.links[entry].len() as isize - 1;
        while current_level > 0 {
            let found = self.layer(vectors, query, cursor, current_level as usize, 1);
            cursor = found[0].id;
            current_level -= 1;
        }
        let width = MIN_SEARCH_WIDTH.max(limit.saturating_mul(8));
        self.layer(vectors, query, cursor, 0, width)
            .into_iter()
            .map(|candidate| candidate.id)
            .collect()
    }
}

fn dot_product(left: &[f32], right: &[f32]) -> f64 {
    let mut sum = 0.0f64;
    for (lhs, rhs) in left.iter().zip(right) {
        sum += f64::from(*lhs) * f64::from(*rhs);
    }
    sum
}

fn deterministic_level(id: usize) -> usize {
    let digest = Sha256::digest(id.to_string().as_bytes());
    let hash = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]]);
    let ratio = (f64::from(hash) + 1.0) / 4_294_967_296.0;
    let level = (-ratio.ln() / (DEGREE as f64).ln()).floor();
    (level as usize).min(MAX_LEVEL)
}

fn validate_vector_shape(vectors: &[f32], dim: u32) -> Result<(usize, usize), String> {
    let dim = dim as usize;
    if dim == 0 {
        return Err("Invalid dimension".to_string());
    }
    if !vectors.len().is_multiple_of(dim) {
        return Err("Invalid vector data".to_string());
    }
    if !vectors.iter().all(|value| value.is_finite()) {
        return Err("Vectors must contain only finite numbers.".to_string());
    }
    Ok((dim, vectors.len() / dim))
}

fn validate_query_vector(query: &[f32], dim: usize) -> Result<(), String> {
    if query.len() != dim {
        return Err("Invalid query dimension".to_string());
    }
    if !query.iter().all(|value| value.is_finite()) {
        return Err("Query vector must contain only finite numbers.".to_string());
    }
    Ok(())
}

/// Stateful native HNSW index keeping vectors and adjacency lists resident in Rust memory so
/// repeated queries avoid reparsing JSON or re-copying vectors.
pub struct NativeHnswIndex {
    vectors: Vec<f32>,
    graph: HnswGraph,
}

impl NativeHnswIndex {
    pub fn new(vectors: &[f32], dim: u32, layers_json: Option<&str>) -> Result<Self, String> {
        let (dim, count) = validate_vector_shape(vectors, dim)?;
        let graph = match layers_json {
            Some(json) => HnswGraph::from_links(dim, count, parse_layers(json, count)?),
            None => {
                let mut graph = HnswGraph::new(dim, count);
                for id in 0..count {
                    graph.insert(vectors, id);
                }
                graph
            }
        };
        Ok(Self {
            vectors: vectors.to_vec(),
            graph,
        })
    }

    pub fn layers_json(&self) -> Result<String, String> {
        serde_json::to_string(&self.graph.links).map_err(|error| format!("Invalid graph: {error}"))
    }

    pub fn query(&mut self, query: &[f32], limit: u32) -> Result<Vec<u32>, String> {
        validate_query_vector(query, self.graph.dim)?;
        Ok(self.graph.candidates(&self.vectors, query, limit as usize))
    }
}

/// Build the HNSW adjacency lists and serialize them as JSON.
pub fn build_hnsw_graph(vectors: &[f32], dim: u32) -> Result<String, String> {
    let (dim, count) = validate_vector_shape(vectors, dim)?;
    let mut graph = HnswGraph::new(dim, count);
    for id in 0..count {
        graph.insert(vectors, id);
    }
    serde_json::to_string(&graph.links).map_err(|error| format!("Invalid graph: {error}"))
}

/// Load a persisted HNSW graph and return candidate indices in score order.
pub fn query_hnsw(
    vectors: &[f32],
    dim: u32,
    layers_json: &str,
    query: &[f32],
    limit: u32,
) -> Result<Vec<u32>, String> {
    let (dim, count) = validate_vector_shape(vectors, dim)?;
    validate_query_vector(query, dim)?;
    let links = parse_layers(layers_json, count)?;
    let mut graph = HnswGraph::from_links(dim, count, links);
    Ok(graph.candidates(vectors, query, limit as usize))
}

/// Brute-force cosine top-K over unit vectors with deterministic tie-breaking.
pub fn cosine_top_k(
    vectors: &[f32],
    dim: u32,
    query: &[f32],
    limit: u32,
) -> Result<Vec<ScoredIndex>, String> {
    let (dim, count) = validate_vector_shape(vectors, dim)?;
    validate_query_vector(query, dim)?;
    let limit = limit as usize;
    if limit == 0 || count == 0 {
        return Ok(Vec::new());
    }
    let mut scored: Vec<ScoredIndex> = if count >= PARALLEL_COSINE_THRESHOLD {
        (0..count)
            .into_par_iter()
            .map(|index| score_index(vectors, dim, query, index))
            .collect()
    } else {
        (0..count)
            .map(|index| score_index(vectors, dim, query, index))
            .collect()
    };
    scored.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(Ordering::Equal)
            .then_with(|| left.index.cmp(&right.index))
    });
    scored.truncate(limit);
    Ok(scored)
}

fn score_index(vectors: &[f32], dim: usize, query: &[f32], index: usize) -> ScoredIndex {
    let start = index * dim;
    ScoredIndex {
        index: index as u32,
        score: dot_product(query, &vectors[start..start + dim]),
    }
}

fn parse_layers(layers_json: &str, count: usize) -> Result<Vec<Vec<Vec<u32>>>, String> {
    let value: serde_json::Value =
        serde_json::from_str(layers_json).map_err(|_| "Invalid graph JSON".to_string())?;
    let Some(raw_links) = value.as_array() else {
        return Err("Invalid graph size".to_string());
    };
    if raw_links.len() != count {
        return Err("Invalid graph size".to_string());
    }
    let count_float = count as f64;
    let mut links = Vec::with_capacity(count);
    for raw_levels in raw_links {
        let Some(raw_levels) = raw_levels.as_array() else {
            return Err("Invalid layers".to_string());
        };
        if raw_levels.is_empty() || raw_levels.len() > MAX_LEVEL + 1 {
            return Err("Invalid layers".to_string());
        }
        let mut levels = Vec::with_capacity(raw_levels.len());
        for raw_neighbors in raw_levels {
            let Some(raw_neighbors) = raw_neighbors.as_array() else {
                return Err("Invalid edge".to_string());
            };
            if raw_neighbors.len() > DEGREE * 2 {
                return Err("Invalid edge".to_string());
            }
            let mut neighbors = Vec::with_capacity(raw_neighbors.len());
            for raw_id in raw_neighbors {
                let Some(id) = raw_id.as_f64() else {
                    return Err("Invalid edge".to_string());
                };
                if id < 0.0 || id.fract() != 0.0 || id >= count_float {
                    return Err("Invalid edge".to_string());
                }
                neighbors.push(id as u32);
            }
            levels.push(neighbors);
        }
        links.push(levels);
    }
    Ok(links)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_unit_vectors(count: usize, dim: usize, seed: &mut u64) -> Vec<f32> {
        let mut vectors = Vec::with_capacity(count * dim);
        for _ in 0..count {
            let mut values = Vec::with_capacity(dim);
            let mut norm = 0.0f64;
            for _ in 0..dim {
                *seed = (*seed * 16807) % 2_147_483_647;
                let value = (*seed as f64 / 2_147_483_647.0 - 0.5) as f32;
                norm += f64::from(value) * f64::from(value);
                values.push(value);
            }
            let norm = norm.sqrt();
            vectors.extend(
                values
                    .into_iter()
                    .map(|value| (f64::from(value) / norm) as f32),
            );
        }
        vectors
    }

    #[test]
    fn deterministic_levels_match_node_reference() {
        let levels: Vec<usize> = (0..10).map(deterministic_level).collect();
        assert_eq!(levels, vec![0, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
        let elevated = (0..2000).filter(|&id| deterministic_level(id) > 0).count();
        assert!(
            (80..320).contains(&elevated),
            "roughly 1/10 of ids should be above level 0: {elevated}"
        );
    }

    #[test]
    fn build_and_query_round_trip_has_high_recall() {
        let dim = 32usize;
        let count = 640usize;
        let mut seed = 842u64;
        let vectors = synthetic_unit_vectors(count, dim, &mut seed);
        let graph_json = build_hnsw_graph(&vectors, dim as u32).expect("build");
        let rebuilt = build_hnsw_graph(&vectors, dim as u32).expect("rebuild");
        assert_eq!(graph_json, rebuilt, "graph build must be deterministic");
        let parsed: serde_json::Value = serde_json::from_str(&graph_json).expect("json");
        let links = parsed.as_array().expect("adjacency array");
        assert_eq!(links.len(), count);
        assert!(
            links
                .iter()
                .any(|levels| levels.as_array().is_some_and(|items| items.len() > 1)),
            "graph should contain nodes with multiple levels"
        );

        let mut correct = 0usize;
        let total = 20 * 5;
        for _ in 0..20 {
            let query = synthetic_unit_vectors(1, dim, &mut seed);
            let mut exact: Vec<(usize, f64)> = (0..count)
                .map(|id| {
                    let start = id * dim;
                    (id, dot_product(&query, &vectors[start..start + dim]))
                })
                .collect();
            exact.sort_by(|left, right| right.1.partial_cmp(&left.1).unwrap_or(Ordering::Equal));
            let candidates =
                query_hnsw(&vectors, dim as u32, &graph_json, &query, 5).expect("query");
            let near: Vec<usize> = candidates.iter().take(5).map(|id| *id as usize).collect();
            for (id, _) in exact.iter().take(5) {
                if near.contains(id) {
                    correct += 1;
                }
            }
        }
        assert!(
            correct as f64 / total as f64 >= 0.95,
            "recall {correct}/{total}"
        );
    }

    #[test]
    fn query_validates_inputs_and_accepts_empty_graph() {
        assert!(build_hnsw_graph(&[1.0, 2.0], 0).is_err());
        assert!(build_hnsw_graph(&[1.0, 2.0, 3.0], 2).is_err());
        assert!(query_hnsw(&[1.0, 2.0], 2, "[]", &[1.0], 5).is_err());
        assert_eq!(
            query_hnsw(&[], 2, "[]", &[1.0, 2.0], 5).expect("empty"),
            Vec::<u32>::new()
        );

        let vectors = [1.0f32, 0.0, 0.0, 1.0];
        assert_eq!(
            query_hnsw(&vectors, 2, "not json", &[1.0, 0.0], 5),
            Err("Invalid graph JSON".to_string())
        );
        assert_eq!(
            query_hnsw(&vectors, 2, "{}", &[1.0, 0.0], 5),
            Err("Invalid graph size".to_string())
        );
        assert_eq!(
            query_hnsw(&vectors, 2, "[[],[]]", &[1.0, 0.0], 5),
            Err("Invalid layers".to_string())
        );
        assert_eq!(
            query_hnsw(&vectors, 2, "[[]]", &[1.0, 0.0], 5),
            Err("Invalid graph size".to_string())
        );
        assert_eq!(
            query_hnsw(&vectors, 2, "[[[],[]],[[],[]]]", &[1.0, 0.0], 5),
            Ok(vec![0])
        );
        let too_many_levels = format!(
            "[[{}],[[]]]",
            (0..MAX_LEVEL + 2)
                .map(|_| "[[]]")
                .collect::<Vec<_>>()
                .join(",")
        );
        assert_eq!(
            query_hnsw(&vectors, 2, &too_many_levels, &[1.0, 0.0], 5),
            Err("Invalid layers".to_string())
        );
        let excessive_degree = format!(
            "[[[{}]],[[]]]",
            (0..DEGREE * 2 + 1)
                .map(|_| "1")
                .collect::<Vec<_>>()
                .join(",")
        );
        assert_eq!(
            query_hnsw(&vectors, 2, &excessive_degree, &[1.0, 0.0], 5),
            Err("Invalid edge".to_string())
        );
        assert_eq!(
            query_hnsw(&vectors, 2, "[[[2]],[[]]]", &[1.0, 0.0], 5),
            Err("Invalid edge".to_string())
        );
        assert_eq!(
            query_hnsw(&vectors, 2, "[[[1.5]],[[]]]", &[1.0, 0.0], 5),
            Err("Invalid edge".to_string())
        );
        assert_eq!(
            query_hnsw(&vectors, 2, "[[[-1]],[[]]]", &[1.0, 0.0], 5),
            Err("Invalid edge".to_string())
        );
    }

    #[test]
    fn query_prefers_close_vectors_in_score_order() {
        let vectors: Vec<f32> = vec![1.0, 0.0, 0.0, 1.0, 0.8, 0.6];
        let graph = "[[[1,2],[1]],[[]],[[1]]]";
        let candidates = query_hnsw(&vectors, 2, graph, &[1.0, 0.0], 5).expect("query");
        assert_eq!(candidates.first(), Some(&0));
        assert!(candidates.contains(&1));
        assert!(candidates.contains(&2));
    }

    #[test]
    fn cosine_top_k_orders_and_breaks_ties_by_index() {
        let vectors = [1.0f32, 0.0, 1.0, 0.0, 0.0, 1.0];
        let top = cosine_top_k(&vectors, 2, &[1.0, 0.0], 10).expect("top");
        assert_eq!(top.len(), 3);
        assert_eq!(top[0].index, 0);
        assert_eq!(top[1].index, 1);
        assert!((top[0].score - 1.0).abs() < 1e-12);
        assert!((top[1].score - 1.0).abs() < 1e-12);
        assert_eq!(top[2].index, 2);
        assert!((top[2].score - 0.0).abs() < 1e-12);

        let limited = cosine_top_k(&vectors, 2, &[1.0, 0.0], 1).expect("top");
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].index, 0);
        assert!(
            cosine_top_k(&vectors, 2, &[1.0, 0.0], 0)
                .expect("top")
                .is_empty()
        );
        assert!(cosine_top_k(&[1.0, 2.0, 3.0], 2, &[1.0, 0.0], 5).is_err());
        assert!(cosine_top_k(&[1.0, 0.0], 2, &[1.0], 5).is_err());
    }

    #[test]
    fn cosine_top_k_parallel_path_matches_count() {
        let dim = 2usize;
        let count = PARALLEL_COSINE_THRESHOLD + 16;
        let mut vectors = Vec::with_capacity(count * dim);
        for index in 0..count {
            let angle = index as f32 * 0.001;
            vectors.push(angle.cos());
            vectors.push(angle.sin());
        }
        let top = cosine_top_k(&vectors, dim as u32, &[1.0, 0.0], 32).expect("top");
        assert_eq!(top.len(), 32);
        for pair in top.windows(2) {
            assert!(pair[0].score >= pair[1].score);
        }
        assert_eq!(top[0].index, 0);
    }

    #[test]
    fn non_finite_vectors_and_queries_are_rejected() {
        let vectors = [1.0f32, 0.0, 0.0, 1.0];
        let layers = "[[[1]],[[0]]]";
        let vectors_error = "Vectors must contain only finite numbers.";
        let query_error = "Query vector must contain only finite numbers.";
        for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let bad_vectors = [value, 0.0];
            assert_eq!(
                build_hnsw_graph(&bad_vectors, 2).err().as_deref(),
                Some(vectors_error)
            );
            assert_eq!(
                query_hnsw(&bad_vectors, 2, layers, &[1.0, 0.0], 5)
                    .err()
                    .as_deref(),
                Some(vectors_error)
            );
            assert_eq!(
                cosine_top_k(&bad_vectors, 2, &[1.0, 0.0], 5)
                    .err()
                    .as_deref(),
                Some(vectors_error)
            );
            assert_eq!(
                NativeHnswIndex::new(&bad_vectors, 2, None).err().as_deref(),
                Some(vectors_error)
            );

            let bad_query = [value, 0.0];
            assert_eq!(
                query_hnsw(&vectors, 2, layers, &bad_query, 5)
                    .err()
                    .as_deref(),
                Some(query_error)
            );
            assert_eq!(
                cosine_top_k(&vectors, 2, &bad_query, 5).err().as_deref(),
                Some(query_error)
            );
            let mut index = NativeHnswIndex::new(&vectors, 2, Some(layers)).expect("finite index");
            assert_eq!(
                index.query(&bad_query, 5).err().as_deref(),
                Some(query_error)
            );
        }
    }
}
