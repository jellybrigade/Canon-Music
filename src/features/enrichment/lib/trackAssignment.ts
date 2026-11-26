/**
 * The pairing of rows to columns with the lowest total cost (Hungarian method, O(n²m)). Every row is
 * paired when there are no more rows than columns, every column otherwise; pairs come back by row.
 */
export function assignMinCost(costs: ReadonlyArray<ReadonlyArray<number>>): Array<[number, number]> {
  const rowCount = costs.length;
  const columnCount = costs[0]?.length ?? 0;
  if (rowCount === 0 || columnCount === 0) return [];
  if (rowCount > columnCount) {
    const transposed = Array.from({ length: columnCount }, (_, c) => costs.map((row) => row[c] ?? 0));
    return assignMinCost(transposed)
      .map(([c, r]): [number, number] => [r, c])
      .sort((a, b) => a[0] - b[0]);
  }
  return assignRows(costs, rowCount, columnCount);
}

// Potentials over 1-based rows and columns; column 0 is the virtual start of each augmenting path.
function assignRows(costs: ReadonlyArray<ReadonlyArray<number>>, rowCount: number, columnCount: number) {
  const cost = (row: number, column: number) => costs[row - 1]?.[column - 1] ?? 0;
  const rowPotential = new Array<number>(rowCount + 1).fill(0);
  const columnPotential = new Array<number>(columnCount + 1).fill(0);
  const rowOfColumn = new Array<number>(columnCount + 1).fill(0);
  const previousColumn = new Array<number>(columnCount + 1).fill(0);

  for (let row = 1; row <= rowCount; row++) {
    rowOfColumn[0] = row;
    let column = 0;
    const slack = new Array<number>(columnCount + 1).fill(Number.POSITIVE_INFINITY);
    const isUsed = new Array<boolean>(columnCount + 1).fill(false);
    do {
      isUsed[column] = true;
      const pathRow = rowOfColumn[column] ?? 0;
      let delta = Number.POSITIVE_INFINITY;
      let nextColumn = 0;
      for (let c = 1; c <= columnCount; c++) {
        if (isUsed[c]) continue;
        const reduced = cost(pathRow, c) - (rowPotential[pathRow] ?? 0) - (columnPotential[c] ?? 0);
        if (reduced < (slack[c] ?? 0)) {
          slack[c] = reduced;
          previousColumn[c] = column;
        }
        if ((slack[c] ?? 0) < delta) {
          delta = slack[c] ?? 0;
          nextColumn = c;
        }
      }
      for (let c = 0; c <= columnCount; c++) {
        if (isUsed[c]) {
          const r = rowOfColumn[c] ?? 0;
          rowPotential[r] = (rowPotential[r] ?? 0) + delta;
          columnPotential[c] = (columnPotential[c] ?? 0) - delta;
        } else {
          slack[c] = (slack[c] ?? 0) - delta;
        }
      }
      column = nextColumn;
    } while (rowOfColumn[column] !== 0);
    do {
      const previous = previousColumn[column] ?? 0;
      rowOfColumn[column] = rowOfColumn[previous] ?? 0;
      column = previous;
    } while (column !== 0);
  }

  const pairs: Array<[number, number]> = [];
  for (let c = 1; c <= columnCount; c++) {
    const r = rowOfColumn[c] ?? 0;
    if (r !== 0) pairs.push([r - 1, c - 1]);
  }
  return pairs.sort((a, b) => a[0] - b[0]);
}
