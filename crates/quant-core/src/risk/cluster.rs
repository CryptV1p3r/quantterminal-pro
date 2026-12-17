//! Average-linkage hierarchical clustering of a correlation matrix.

// Index loops mirror the textbook formulas of these small dense matrices.
#![allow(clippy::needless_range_loop)]

use serde::Serialize;

/// One merge: clusters `a < b` (leaves are `0..n`, the cluster made by merge `m` is `n + m`)
/// joined at `distance`, holding `size` leaves.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Linkage {
    /// Smaller cluster id.
    pub a: usize,
    /// Larger cluster id.
    pub b: usize,
    /// Average distance between their leaves.
    pub distance: f64,
    /// Leaves in the merged cluster.
    pub size: usize,
}

/// Clusters `corr` on `√(½(1 − ρ))` by average linkage, merging the closest pair at each step
/// (ties: lowest ids). Average linkage is reducible, so merge distances never decrease and the
/// merges equal SciPy's (`linkage(..., "average")`, which relabels by distance). Returns the
/// merges, the leaf order (pre-order, smaller id first) and 1-based cluster numbers for the
/// cut at `cut` (numbered by first appearance in leaf order). Undefined correlations count as
/// zero.
pub fn average_linkage(corr: &[Vec<f64>], cut: f64) -> (Vec<Linkage>, Vec<usize>, Vec<usize>) {
    let n = corr.len();
    let dist = |i: usize, j: usize| {
        let r = if corr[i][j].is_finite() {
            corr[i][j]
        } else {
            0.0
        };
        libm::sqrt((0.5 * (1.0 - r)).max(0.0))
    };
    // Active clusters: id, size, distance row to other actives (by id).
    let total = 2 * n - 1;
    let mut d = vec![vec![f64::NAN; total]; total];
    for i in 0..n {
        for j in 0..n {
            if i != j {
                d[i][j] = dist(i, j);
            }
        }
    }
    let mut size = vec![0usize; total];
    size[..n].fill(1);
    let mut active: Vec<usize> = (0..n).collect();
    let mut merges = Vec::with_capacity(n.saturating_sub(1));
    for m in 0..n.saturating_sub(1) {
        let mut best = (f64::INFINITY, 0, 0);
        for (x, &i) in active.iter().enumerate() {
            for &j in &active[x + 1..] {
                if d[i][j] < best.0 {
                    best = (d[i][j], i, j);
                }
            }
        }
        let (dij, i, j) = best;
        let new = n + m;
        size[new] = size[i] + size[j];
        for &k in &active {
            if k != i && k != j {
                let v = (size[i] as f64 * d[i][k] + size[j] as f64 * d[j][k]) / size[new] as f64;
                d[new][k] = v;
                d[k][new] = v;
            }
        }
        active.retain(|&k| k != i && k != j);
        active.push(new);
        merges.push(Linkage {
            a: i.min(j),
            b: i.max(j),
            distance: dij,
            size: size[new],
        });
    }
    // Leaf order: pre-order from the root, smaller child first.
    let mut order = Vec::with_capacity(n);
    if n > 0 {
        let mut stack = vec![total - 1];
        while let Some(c) = stack.pop() {
            if c < n {
                order.push(c);
            } else {
                let mg = &merges[c - n];
                stack.push(mg.b);
                stack.push(mg.a);
            }
        }
    }
    // Clusters: union the merges at or below the cut.
    let mut parent: Vec<usize> = (0..total).collect();
    fn find(p: &mut [usize], x: usize) -> usize {
        let mut r = x;
        while p[r] != r {
            r = p[r];
        }
        let mut y = x;
        while p[y] != r {
            let next = p[y];
            p[y] = r;
            y = next;
        }
        r
    }
    for (m, mg) in merges.iter().enumerate() {
        if mg.distance <= cut {
            let new = n + m;
            let (ra, rb) = (find(&mut parent, mg.a), find(&mut parent, mg.b));
            parent[ra] = new;
            parent[rb] = new;
        }
    }
    let mut label = vec![0usize; n];
    let mut roots: Vec<usize> = Vec::new();
    for &leaf in &order {
        let r = find(&mut parent, leaf);
        let pos = roots.iter().position(|x| *x == r).unwrap_or_else(|| {
            roots.push(r);
            roots.len() - 1
        });
        label[leaf] = pos + 1;
    }
    (merges, order, label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_blocks() {
        let corr = vec![
            vec![1.0, 0.9, 0.1, 0.0],
            vec![0.9, 1.0, 0.2, 0.1],
            vec![0.1, 0.2, 1.0, 0.8],
            vec![0.0, 0.1, 0.8, 1.0],
        ];
        let (z, order, labels) = average_linkage(&corr, 0.5);
        assert_eq!((z[0].a, z[0].b), (0, 1));
        assert_eq!((z[1].a, z[1].b), (2, 3));
        assert_eq!((z[2].a, z[2].b, z[2].size), (4, 5, 4));
        assert_eq!(order, [0, 1, 2, 3]);
        assert_eq!(labels, [1, 1, 2, 2]);
        let want = (libm::sqrt(0.45) + libm::sqrt(0.4) + libm::sqrt(0.5) + libm::sqrt(0.45)) / 4.0;
        assert!((z[2].distance - want).abs() < 1e-12);
    }
}
