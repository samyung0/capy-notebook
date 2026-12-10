//! The elbowed route's search (`affine/blocks/surface/src/utils/a-star.ts`,
//! `graph.ts`, `priority-queue.ts`), ported step for step: the same graph of
//! candidate points, the same heap and tie-breaks, so the same route comes
//! out. Points are the editor's objects by identity: here, places in one
//! list.

use std::collections::HashMap;

use super::gfx::{Bound, V, almost_equal, is_overlap, line_polygon_intersects};
use super::route::V3;
use crate::Refusal;

/// More steps than any board's route takes; the editor would hang.
const STEPS_MAX: usize = 1_000_000;

fn cost(a: V3, b: V3) -> f64 {
    (a[0] - b[0]).abs() + (a[1] - b[1]).abs()
}

/// `compare` over `[diagonalCount, pointPriority, distCost]`: the distance
/// within 0.01, then fewer turns, then the higher point priority.
fn compare(a: [f64; 3], b: [f64; 3]) -> i8 {
    if a[2] + 0.01 < b[2] {
        -1
    } else if a[2] - 0.01 > b[2] {
        1
    } else if a[0] < b[0] {
        -1
    } else if a[0] > b[0] {
        1
    } else if a[1] > b[1] {
        -1
    } else if a[1] < b[1] {
        1
    } else {
        0
    }
}

fn diagonal_count(a: V3, last: V3, last2: V3) -> f64 {
    let eq = |x: f64, y: f64| almost_equal(x, y, 0.0001);
    if eq(a[0], last[0]) && eq(a[0], last2[0]) {
        return 0.0;
    }
    if eq(a[1], last[1]) && eq(a[1], last2[1]) {
        return 0.0;
    }
    1.0
}

fn point_almost_equal(a: V3, b: V3) -> bool {
    almost_equal(a[0], b[0], 0.02) && almost_equal(a[1], b[1], 0.02)
}

/// `PriorityQueue`: a binary heap with the editor's sifts.
struct Queue {
    heap: Vec<(usize, [f64; 3])>,
}

impl Queue {
    fn bubble_down(&mut self) {
        let mut index = 0;
        let length = self.heap.len();
        let element = self.heap[0];
        loop {
            let (left, right) = (2 * index + 1, 2 * index + 2);
            let mut swap = None;
            if left < length && compare(self.heap[left].1, element.1) < 0 {
                swap = Some(left);
            }
            if right < length {
                let beats = match swap {
                    None => compare(self.heap[right].1, element.1) < 0,
                    Some(_) => compare(self.heap[right].1, self.heap[left].1) < 0,
                };
                if beats {
                    swap = Some(right);
                }
            }
            let Some(swap) = swap else { break };
            self.heap[index] = self.heap[swap];
            self.heap[swap] = element;
            index = swap;
        }
    }

    fn bubble_up(&mut self, mut index: usize) {
        let element = self.heap[index];
        while index > 0 {
            let parent_index = (index - 1) / 2;
            let parent = self.heap[parent_index];
            if compare(parent.1, element.1) <= 0 {
                break;
            }
            self.heap[parent_index] = element;
            self.heap[index] = parent;
            index = parent_index;
        }
    }

    fn dequeue(&mut self) -> Option<usize> {
        let min = self.heap.first().map(|node| node.0);
        let end = self.heap.pop();
        if let Some(end) = end
            && !self.heap.is_empty()
        {
            self.heap[0] = end;
            self.bubble_down();
        }
        min
    }

    fn enqueue(&mut self, value: usize, priority: [f64; 3]) {
        self.heap.push((value, priority));
        self.bubble_up(self.heap.len() - 1);
    }
}

/// `Graph`: each point's nearest neighbours up, down, left and right that no
/// box stands between.
struct Graph<'a> {
    points: &'a [V3],
    x_map: HashMap<u64, Vec<usize>>,
    y_map: HashMap<u64, Vec<usize>>,
    blocks: &'a [Bound],
    expanded: &'a [Bound],
}

/// A Map key as `SameValueZero` compares numbers.
fn key(n: f64) -> u64 {
    if n == 0.0 { 0 } else { n.to_bits() }
}

/// `isOverlap` of graph.ts: two segments on one horizontal or vertical
/// line that overlap.
fn on_line_overlap(line: [V; 2], line2: [V; 2]) -> bool {
    let y0 = line[0][1];
    if [line[0][1], line[1][1], line2[0][1], line2[1][1]]
        .iter()
        .all(|&y| almost_equal(y, y0, 0.02))
    {
        return is_overlap(line, line2, 0, true);
    }
    let x0 = line[0][0];
    if [line[0][0], line[1][0], line2[0][0], line2[1][0]]
        .iter()
        .all(|&x| almost_equal(x, x0, 0.02))
    {
        return is_overlap(line, line2, 1, true);
    }
    false
}

impl<'a> Graph<'a> {
    fn new(points: &'a [V3], order: &[usize], blocks: &'a [Bound], expanded: &'a [Bound]) -> Self {
        let mut x_map: HashMap<u64, Vec<usize>> = HashMap::new();
        let mut y_map: HashMap<u64, Vec<usize>> = HashMap::new();
        for &i in order {
            x_map.entry(key(points[i][0])).or_default().push(i);
            y_map.entry(key(points[i][1])).or_default().push(i);
        }
        Graph {
            points,
            x_map,
            y_map,
            blocks,
            expanded,
        }
    }

    fn is_block(&self, sp: V3, ep: V3) -> bool {
        let (s, e) = ([sp[0], sp[1]], [ep[0], ep[1]]);
        self.blocks.iter().any(|block| {
            line_polygon_intersects(s, e, &block.points()).is_some_and(|found| found.len() == 2)
                || block.holds(s, 0.0)
                || block.holds(e, 0.0)
                || [
                    block.left_line(),
                    block.upper_line(),
                    block.right_line(),
                    block.lower_line(),
                ]
                .into_iter()
                .any(|line| on_line_overlap(line, [s, e]))
        }) || self.expanded.iter().any(|block| {
            line_polygon_intersects(s, e, &block.expand_all(-0.5).points())
                .is_some_and(|found| found.len() == 2)
        })
    }

    /// `neighbors`: in the editor's order, each once.
    fn neighbors(&self, cur: usize) -> Vec<usize> {
        let current = self.points[cur];
        let near =
            |a: V3, b: V3| almost_equal(a[0], b[0], 0.0001) && almost_equal(a[1], b[1], 0.0001);
        let mut found: Vec<usize> = Vec::new();
        let add = |found: &mut Vec<usize>, i: usize| {
            if !found.contains(&i) {
                found.push(i);
            }
        };
        for (map, along, at) in [(&self.x_map, 1, 0), (&self.y_map, 0, 1)] {
            let Some(line) = map.get(&key(current[at])) else {
                continue;
            };
            let (mut plus_min, mut minus_min) = (f64::INFINITY, f64::INFINITY);
            let (mut plus, mut minus) = (None, None);
            for &i in line {
                let point = self.points[i];
                if near(point, current) {
                    continue;
                }
                let dif = point[along] - current[along];
                if dif > 0.0 && dif < plus_min {
                    plus_min = dif;
                    plus = Some(i);
                }
                if dif < 0.0 && dif.abs() < minus_min {
                    minus_min = dif.abs();
                    minus = Some(i);
                }
            }
            for side in [plus, minus].into_iter().flatten() {
                if !self.is_block(current, self.points[side]) {
                    add(&mut found, side);
                }
            }
        }
        found
    }
}

/// One point's histories: the costs, turns and priorities of each way in,
/// and where each came from.
#[derive(Clone, Default)]
struct Ways {
    costs: Vec<f64>,
    turns: Vec<f64>,
    priorities: Vec<f64>,
    from: Vec<usize>,
    indexes: Vec<isize>,
}

/// `findAllMinimalIndexs`.
fn minimal(
    data: &[f64],
    less: impl Fn(f64, f64) -> bool,
    eq: impl Fn(f64, f64) -> bool,
) -> Vec<usize> {
    let mut min = f64::INFINITY;
    let mut indexes = Vec::new();
    for (i, &cur) in data.iter().enumerate() {
        if less(cur, min) {
            min = cur;
            indexes = vec![i];
        } else if eq(cur, min) {
            indexes.push(i);
        }
    }
    indexes
}

/// `findAllMaximalIndexs`.
fn maximal(data: &[f64]) -> Vec<usize> {
    let mut max = f64::NEG_INFINITY;
    let mut indexes = Vec::new();
    for (i, &cur) in data.iter().enumerate() {
        if cur > max {
            max = cur;
            indexes = vec![i];
        } else if cur == max {
            indexes.push(i);
        }
    }
    indexes
}

/// `AStarRunner`.
pub struct AStar;

impl AStar {
    /// The route from `original_sp` through the step out `sp` to the step in
    /// `ep` and on to `original_ep`, over the candidates `order` of
    /// `points` (`AStarRunner.run`, then `path`).
    #[allow(clippy::too_many_arguments)]
    pub fn run(
        mut points: Vec<V3>,
        order: &[usize],
        sp: usize,
        ep: usize,
        original_sp: V3,
        original_ep: V3,
        blocks: &[Bound],
        expanded: &[Bound],
    ) -> Result<Vec<V3>, Refusal> {
        let original_sp_id = points.len();
        points.push(original_sp);
        let mut original_ep_id = points.len();
        points.push(original_ep);
        points[sp][2] = 0.0;
        points[ep][2] = 0.0;
        points[original_ep_id][2] = 0.0;
        let graph = Graph::new(&points, order, blocks, expanded);

        let mut ways: HashMap<usize, Ways> = HashMap::new();
        ways.insert(
            sp,
            Ways {
                costs: vec![0.0],
                turns: vec![0.0],
                priorities: vec![0.0],
                from: vec![original_sp_id],
                indexes: vec![-1],
            },
        );
        ways.insert(original_sp_id, Ways::default());
        let mut frontier = Queue { heap: Vec::new() };
        frontier.enqueue(sp, [0.0, 0.0, 0.0]);

        let mut complete = false;
        let mut steps = 0;
        'run: while !complete {
            steps += 1;
            if steps > STEPS_MAX {
                return Err(Refusal::Unsupported(
                    "a connector whose route never ends".into(),
                ));
            }
            // An empty frontier ends the search where it stands.
            let Some(current) = frontier.dequeue() else {
                break;
            };
            if current == ep && point_almost_equal(points[ep], points[original_ep_id]) {
                original_ep_id = ep;
            }
            // `_neighbors`: less the points it was reached from.
            let mut neighbors = graph.neighbors(current);
            if let Some(came) = ways.get(&current) {
                for &from in &came.from {
                    if let Some(index) = neighbors
                        .iter()
                        .position(|&n| point_almost_equal(points[n], points[from]))
                    {
                        neighbors.remove(index);
                    }
                }
            }
            if current == ep {
                neighbors.push(original_ep_id);
            }
            for next in neighbors {
                let Some(cur) = ways.get(&current).cloned() else {
                    continue;
                };
                let (c, n) = (points[current], points[next]);
                let new_costs: Vec<f64> = cur.costs.iter().map(|co| co + cost(c, n)).collect();
                let new_turns: Vec<f64> = cur
                    .turns
                    .iter()
                    .enumerate()
                    .map(|(i, count)| count + diagonal_count(n, c, points[cur.from[i]]))
                    .collect();
                let new_priorities: Vec<f64> = cur.priorities.iter().map(|p| p + n[2]).collect();
                let index = if new_costs.len() == 1 {
                    0
                } else {
                    let by_cost = minimal(
                        &new_costs,
                        |a, b| a + 0.01 < b,
                        |a, b| almost_equal(a, b, 0.02),
                    );
                    if by_cost.len() == 1 {
                        by_cost[0]
                    } else {
                        let turns: Vec<f64> = by_cost.iter().map(|&i| new_turns[i]).collect();
                        let by_turns = minimal(&turns, |a, b| a < b, |a, b| a == b);
                        if by_turns.len() == 1 {
                            by_cost[by_turns[0]]
                        } else {
                            let priorities: Vec<f64> = by_turns
                                .iter()
                                .map(|&i| new_priorities[by_cost[i]])
                                .collect();
                            // The editor indexes the cost list with this one's place.
                            *maximal(&priorities).first().ok_or_else(|| {
                                Refusal::Unsupported("a connector whose route fails".into())
                            })?
                        }
                    }
                };
                // `_costSoFar.has(next)`: the start's own way-in holds none.
                let should_enqueue = !ways.get(&next).is_some_and(|w| !w.costs.is_empty());
                let entry = ways.entry(next).or_default();
                entry.costs.push(new_costs[index]);
                entry.turns.push(new_turns[index]);
                entry.priorities.push(new_priorities[index]);
                entry.from.push(current);
                entry.indexes.push(index as isize);
                let priority = [
                    new_turns[index],
                    new_priorities[index],
                    new_costs[index] + cost(n, points[ep]),
                ];
                if should_enqueue {
                    frontier.enqueue(next, priority);
                } else if let Some(at) = frontier.heap.iter().position(|item| item.0 == next) {
                    if compare(priority, frontier.heap[at].1) < 0 {
                        frontier.heap[at].1 = priority;
                        frontier.bubble_up(at);
                    }
                } else {
                    frontier.enqueue(next, priority);
                }
                if point_almost_equal(c, points[ep])
                    && point_almost_equal(n, points[original_ep_id])
                {
                    original_ep_id = next;
                    complete = true;
                    continue 'run;
                }
            }
        }
        // `path`: back from the end along each step's chosen way.
        let mut result = Vec::new();
        let mut current = Some(original_ep_id);
        let mut next_indexes: std::collections::VecDeque<isize> = [0].into();
        while let Some(at) = current {
            result.insert(0, points[at]);
            let Some(came) = ways.get(&at) else {
                return Ok(result);
            };
            let Some(index) = next_indexes.pop_front() else {
                break;
            };
            let chosen = usize::try_from(index).ok();
            next_indexes.push_back(
                chosen
                    .and_then(|i| came.indexes.get(i).copied())
                    .unwrap_or(isize::MIN),
            );
            current = chosen.and_then(|i| came.from.get(i).copied());
            if index == isize::MIN {
                break;
            }
        }
        Ok(result)
    }
}
