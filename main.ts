// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
// Reads every puzzle.txt under MAKEFUN_INPUT_DIR (default /input), writes
// /output/<id>/solution.txt for each. One run answers a whole set of 10.
//
// Method, written from the puzzle spec (no kit code reused):
//  1. Exact line solving: for each row/column, a forward/backward DP over the
//     clue's block placements finds every cell all consistent placements agree
//     on. Propagated to a fixed point over dirty lines only.
//  2. Probing: each unknown cell is tried both ways under propagation; a value
//     that contradicts is ruled out, cells both trials agree on are fixed.
//  3. Depth-first search with propagation and probing at every node,
//     branching on the first unknown cell of the line with the fewest unknowns.
// Any grid that satisfies every clue scores, planted or not, so the search
// stops at the first full grid that verifies. Work is budgeted in counted
// line solves, never by the wall clock, so two runs agree byte for byte.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNK = 0;
const FIL = 1;
const EMP = 2;

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Counted work: one unit per exact line solve. The whole run's budget is
// spent in these units, which keeps the search deterministic.
let work = 0;

// ---------------------------------------------------------------- parsing
function parsePuzzle(text) {
  const lines = text.split('\n');
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const [w, h] = lines[0].trim().split(/\s+/).map(Number);
  const clue = (l) => {
    const t = l.trim();
    return t === '0' || t === '' ? [] : t.split(/\s+/).map(Number);
  };
  const rows = [];
  const cols = [];
  for (let y = 0; y < h; y++) rows.push(clue(lines[1 + y] ?? '0'));
  for (let x = 0; x < w; x++) cols.push(clue(lines[1 + h + x] ?? '0'));
  return { w, h, rows, cols };
}

// ------------------------------------------------------- exact line solve
// solveLine(line, clue, out): every cell the clue's placements agree on.
// line/out are Int8Array views of length L holding UNK/FIL/EMP. Returns
// false when no placement of the blocks fits the known cells.
// Forward table F[j][i]: blocks 0..j-1 fit inside [0, i).
// Backward table B[j][i]: blocks j..k-1 fit inside [i, L).
// Scratch buffers for solveLine, reused across calls (solveLine is never
// re-entered: every call runs to completion before the next starts).
const SC = { preE: null, preF: null, F: null, B: null, canE: null, canF: null, L: 0, K: 0 };
function scratch(L, k) {
  if (SC.L < L || SC.K < k) {
    const nL = Math.max(L, SC.L);
    const nK = Math.max(k, SC.K);
    SC.preE = new Int32Array(nL + 1);
    SC.preF = new Int32Array(nL + 1);
    SC.F = new Uint8Array((nK + 1) * (nL + 1));
    SC.B = new Uint8Array((nK + 1) * (nL + 1));
    SC.canE = new Uint8Array(nL);
    SC.canF = new Uint8Array(nL);
    SC.L = nL;
    SC.K = nK;
  }
  return SC;
}

function solveLine(line, clue, out) {
  const L = line.length;
  const k = clue.length;
  work++;
  const { preE, preF, F, B, canE, canF } = scratch(L, k);
  // Prefix counts so "no EMPTY in [a,b)" / "no FILLED in [a,b)" are O(1).
  for (let i = 0; i < L; i++) {
    preE[i + 1] = preE[i] + (line[i] === EMP ? 1 : 0);
    preF[i + 1] = preF[i] + (line[i] === FIL ? 1 : 0);
  }
  const noE = (a, b) => preE[b] - preE[a] === 0;
  const noF = (a, b) => preF[b] - preF[a] === 0;

  const W = L + 1;
  const Fk = k * W;
  // Boundary cells the DP loops never write: F[j][0] is 0 for j >= 1, and
  // B[j][L] is 0 for j < k. The scratch arrays are reused, so zero them.
  for (let j = 1; j <= k; j++) F[j * W] = 0;
  const Bk = k * W;
  for (let j = 0; j < k; j++) B[j * W + L] = 0;
  for (let i = 0; i <= L; i++) F[i] = noF(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= L; i++) {
      let ok = F[base + i - 1] === 1 && line[i - 1] !== FIL;
      if (!ok) {
        const s = i - len;
        if (s >= 0 && noE(s, i)) {
          if (j === 1) ok = F[s] === 1;
          else ok = s >= 1 && line[s - 1] !== FIL && F[prev + s - 1] === 1;
        }
      }
      F[base + i] = ok ? 1 : 0;
    }
  }
  if (F[Fk + L] !== 1) return false;

  for (let i = 0; i <= L; i++) B[Bk + i] = noF(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W;
    const next = (j + 1) * W;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FIL && B[base + i + 1] === 1;
      if (!ok) {
        const e = i + len;
        if (e <= L && noE(i, e)) {
          if (j === k - 1) ok = B[Bk + e] === 1;
          else ok = e < L && line[e] !== FIL && B[next + e + 1] === 1;
        }
      }
      B[base + i] = ok ? 1 : 0;
    }
  }

  // A cell can be empty when some split of the blocks leaves it out; it can
  // be filled when some block's placement covers it with both sides fitting.
  for (let c = 0; c < L; c++) { canE[c] = 0; canF[c] = 0; }
  for (let c = 0; c < L; c++) {
    for (let j = 0; j <= k; j++) {
      if (F[j * W + c] === 1 && B[j * W + c + 1] === 1) { canE[c] = 1; break; }
    }
  }
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noE(s, s + len)) continue;
      const left = j === 0 ? F[s] === 1 : s >= 1 && line[s - 1] !== FIL && F[j * W + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1 ? B[Bk + e] === 1 : e < L && line[e] !== FIL && B[(j + 1) * W + e + 1] === 1;
      if (!right) continue;
      for (let c = s; c < e; c++) canF[c] = 1;
    }
  }
  for (let c = 0; c < L; c++) {
    // Known cells stay known: the split test for "can be empty" does not
    // look at the cell itself, so it can claim a filled cell may be empty.
    if (line[c] === FIL) { out[c] = FIL; continue; }
    if (line[c] === EMP) { out[c] = EMP; continue; }
    const f = canF[c] === 1;
    const e = canE[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNK : f ? FIL : EMP;
  }
  return true;
}

// ------------------------------------------------------------ propagation
// propagate(p, grid, budget, seedRows, seedCols): line solving to a fixed
// point over the dirty lines only. Returns 'solved' | 'stuck' |
// 'contradiction' | 'budget'. A full grid is checked against every clue.
// Reused propagation buffers (propagate is never re-entered).
const PB = { rowDirty: null, colDirty: null, rowBuf: null, rowOut: null, colBuf: null, colOut: null, w: 0, h: 0 };
function pbuf(w, h) {
  if (PB.w < w || PB.h < h) {
    PB.rowDirty = new Uint8Array(Math.max(h, PB.h));
    PB.colDirty = new Uint8Array(Math.max(w, PB.w));
    PB.rowBuf = new Int8Array(Math.max(w, PB.w));
    PB.rowOut = new Int8Array(Math.max(w, PB.w));
    PB.colBuf = new Int8Array(Math.max(h, PB.h));
    PB.colOut = new Int8Array(Math.max(h, PB.h));
    PB.w = Math.max(w, PB.w);
    PB.h = Math.max(h, PB.h);
  }
  return PB;
}

function propagate(p, grid, budget, seedRows, seedCols) {
  const { w, h, rows, cols } = p;
  const { rowDirty, colDirty, rowBuf, rowOut, colBuf, colOut } = pbuf(w, h);
  rowDirty.fill(0, 0, h);
  colDirty.fill(0, 0, w);
  if (seedRows) for (const y of seedRows) rowDirty[y] = 1;
  else rowDirty.fill(1, 0, h);
  if (seedCols) for (const x of seedCols) colDirty[x] = 1;
  else colDirty.fill(1, 0, w);
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < h; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < w; x++) {
        rowBuf[x] = grid[y * w + x];
        if (rowBuf[x] === UNK) unk++;
      }
      if (unk === 0) continue;
      if (work >= budget) return 'budget';
      if (!solveLine(rowBuf.subarray(0, w), rows[y], rowOut.subarray(0, w))) return 'contradiction';
      for (let x = 0; x < w; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * w + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < w; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < h; y++) {
        colBuf[y] = grid[y * w + x];
        if (colBuf[y] === UNK) unk++;
      }
      if (unk === 0) continue;
      if (work >= budget) return 'budget';
      if (!solveLine(colBuf.subarray(0, h), cols[x], colOut.subarray(0, h))) return 'contradiction';
      for (let y = 0; y < h; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * w + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNK) return 'stuck';
  return verify(p, grid) ? 'solved' : 'contradiction';
}

function clueOfLine(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c === FIL) run++;
    else if (run > 0) { out.push(run); run = 0; }
  }
  if (run > 0) out.push(run);
  return out;
}

function verify(p, grid) {
  const { w, h, rows, cols } = p;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < h; y++) {
    if (!same(clueOfLine(grid.subarray(y * w, (y + 1) * w)), rows[y])) return false;
  }
  for (let x = 0; x < w; x++) {
    const col = [];
    for (let y = 0; y < h; y++) col.push(grid[y * w + x]);
    if (!same(clueOfLine(col), cols[x])) return false;
  }
  return true;
}

// ---------------------------------------------------------------- probing
// probe(p, grid, budget): for each unknown cell, try it filled and empty
// under propagation from that cell's lines only. A value that contradicts
// is ruled out; cells both trials agree on are fixed. Repeats until a full
// pass moves nothing. Returns 'solved' | 'stuck' | 'contradiction' |
// 'budget'. The solved grid is copied back into `grid` on success.
function probe(p, grid, budget) {
  const { w, h } = p;
  const n = w * h;
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < n; cell++) {
      if (grid[cell] !== UNK) continue;
      if (work >= budget) return 'budget';
      const y = (cell / w) | 0;
      const x = cell % w;
      const a = grid.slice();
      a[cell] = FIL;
      const ra = propagate(p, a, budget, [y], [x]);
      if (ra === 'solved') { grid.set(a); return 'solved'; }
      if (ra === 'budget') return 'budget';
      const b = grid.slice();
      b[cell] = EMP;
      const rb = propagate(p, b, budget, [y], [x]);
      if (rb === 'solved' && ra === 'contradiction') { grid.set(b); return 'solved'; }
      if (rb === 'budget') return 'budget';
      if (ra === 'contradiction' && rb === 'contradiction') return 'contradiction';
      let changed = false;
      if (ra === 'contradiction') {
        grid.set(b);
        changed = true;
      } else if (rb === 'contradiction') {
        grid.set(a);
        changed = true;
      } else {
        for (let i = 0; i < n; i++) {
          if (grid[i] === UNK && a[i] !== UNK && a[i] === b[i]) {
            grid[i] = a[i];
            changed = true;
          }
        }
      }
      if (changed) {
        const r = propagate(p, grid, budget);
        if (r === 'solved') return 'solved';
        if (r === 'contradiction') return 'contradiction';
        if (r === 'budget') return 'budget';
        moved = true;
      }
    }
  }
  return 'stuck';
}

// ------------------------------------------------------------------ search
// Branch cell: the first unknown cell of the row or column with the fewest
// unknown cells. Filled is tried first (planted density is near one half,
// so either order is a fair coin; filled first is fixed, hence deterministic).
function branchCell(p, grid) {
  const { w, h } = p;
  let best = -1;
  let bestN = Infinity;
  for (let y = 0; y < h; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < w; x++) {
      if (grid[y * w + x] === UNK) { n++; if (first < 0) first = y * w + x; }
    }
    if (n > 0 && n < bestN) { bestN = n; best = first; }
  }
  for (let x = 0; x < w; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < h; y++) {
      if (grid[y * w + x] === UNK) { n++; if (first < 0) first = y * w + x; }
    }
    if (n > 0 && n < bestN) { bestN = n; best = first; }
  }
  return best;
}

// Depth-first search over propagation, probing at every node (a value a
// trial contradicts is ruled out, cells both trials agree on are fixed),
// branching on the first unknown cell of the line with the fewest unknowns
// (filled first). Returns the solved grid, or null when the tree is
// exhausted or the work budget runs out (the caller then answers with the
// partial grid).
function search(p, grid, budget, depth) {
  const st = propagate(p, grid, budget);
  if (st === 'solved') return grid;
  if (st !== 'stuck') return null;
  const pr = probe(p, grid, budget);
  if (pr === 'solved') return grid;
  if (pr !== 'stuck') return null;
  const cell = branchCell(p, grid);
  if (cell < 0) return null;
  for (const v of [FIL, EMP]) {
    const g = grid.slice();
    g[cell] = v;
    const r = search(p, g, budget, depth + 1);
    if (r) return r;
    if (work >= budget) return null;
  }
  return null;
}

// Solve one puzzle. The per-instance budget scales with the grid so a hard
// instance cannot starve the rest of the set; the caller caps total work.
const DBG = !!process.env.NONO_DEBUG;
function solvePuzzle(p, budget) {
  const startWork = work;
  const grid = new Int8Array(p.w * p.h);
  const r = search(p, grid, budget, 0);
  if (DBG) console.error(`  search: ${r ? 'solved' : 'failed'} work=${work - startWork}`);
  if (r) return { grid: r, solved: true, work: work - startWork };
  return { grid, solved: false, work: work - startWork };
}

// -------------------------------------------------------------------- main
// Work budget for the whole set, in line solves. A line solve runs ~30 us
// on this machine and slower under the grader's sandbox. Each instance may
// spend up to PER_INSTANCE_CAP; the 40-to-50 tier needs under 100k (the
// reference search settles the practice one in 76k), so 150k covers it with
// margin, while the set cap bounds the worst-case wall well inside 60 s.
const SET_BUDGET = 400000;
const PER_INSTANCE_CAP = 200000;

function gridText(p, grid) {
  const lines = [];
  for (let y = 0; y < p.h; y++) {
    let s = '';
    for (let x = 0; x < p.w; x++) s += grid[y * p.w + x] === FIL ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

const ids = readdirSync(INPUT).sort();
for (const id of ids) {
  const p = parsePuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  // This instance may spend up to its per-instance cap, or what the set
  // budget has left, whichever is smaller; unused budget rolls forward.
  const budget = Math.min(work + PER_INSTANCE_CAP, SET_BUDGET);
  const { grid } = solvePuzzle(p, budget);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), gridText(p, grid));
}
