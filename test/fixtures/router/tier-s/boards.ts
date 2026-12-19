/**
 * A board of 600 by 110 mm with four signal layers, like the largest of Tier S. Three nets run along it. In its
 * middle, walls on every layer enclose a pocket of 10 by 10 mm, with an opening of 0.85 mm on its left and on its right
 * side. Two nets each have a pad in the pocket and two outside of it, on either side.
 *
 * A wire of 250 µm needs 250 µm of clearance on both sides, so a lattice must have a row of nodes at least 375 µm from
 * both sides of an opening, and more on a coarse lattice, whose edges between nodes cut corners: at a pitch of 200 µm
 * the opening would need about 0.81 mm, and one at the right place. With `maxLatticeNodes` at a few million, the
 * lattice of the whole board has a pitch like that, and the finer ones have too many nodes. A lattice over the region
 * of the pocket alone can be fine enough to pass.
 */
export function pocketBoard(): string {
  const layers = ['F', 'In1', 'In2', 'B'];
  const wall = (x0: number, y0: number, x1: number, y1: number): string => `(keepout "" (rect signal ${x0} ${y0} ${x1} ${y1}))`;
  // The pocket is the inside of x 295..305 mm and y 50..60 mm; its walls are 1 mm thick. The openings are at y 54.7..55.55 mm.
  const walls = [
    wall(294000, 49000, 306000, 50000),
    wall(294000, 60000, 306000, 61000),
    wall(294000, 50000, 295000, 54700),
    wall(294000, 55550, 295000, 60000),
    wall(305000, 50000, 306000, 54700),
    wall(305000, 55550, 306000, 60000),
  ];
  const pads: [string, number, number][] = [
    // Nets that run along the board.
    ['L1', 5000, 20000],
    ['L2', 595000, 25000],
    ['M1', 5000, 85000],
    ['M2', 595000, 90000],
    ['N1', 5000, 100000],
    ['N2', 595000, 104000],
    // A net with a pad in the pocket that leaves by the left opening, and one that leaves by the right one.
    ['P1', 298000, 55000],
    ['P2', 291000, 58000],
    ['P3', 291000, 52000],
    ['Q1', 302000, 55000],
    ['Q2', 309000, 58000],
    ['Q3', 309000, 52000],
  ];
  const nets = ['L', 'M', 'N', 'P', 'Q'];
  return `(pcb pocket (resolution um 10) (unit um)
  (structure ${layers.map((name) => `(layer ${name} (type signal))`).join(' ')}
    (boundary (path pcb 0 0 0 600000 0 600000 110000 0 110000 0 0))
    ${walls.join('\n    ')}
    (via V) (rule (width 250) (clearance 250)))
  (placement ${pads.map(([ref, x, y]) => `(component Pad (place ${ref} ${x} ${y} front 0))`).join(' ')})
  (library (image Pad (pin Round 1 0 0)) (padstack Round (shape (circle F 600))) (padstack V ${layers.map((name) => `(shape (circle ${name} 600))`).join(' ')}))
  (network ${nets.map((net) => `(net ${net} (pins ${pads.filter(([ref]) => ref.startsWith(net)).map(([ref]) => `${ref}-1`).join(' ')}))`).join(' ')})
  (wiring))`;
}

/**
 * A board of 300 by 75 mm with one signal layer. In its middle, walls enclose a pocket of 10 by 10 mm with an opening
 * of `opening` µm in its left side, at y 35 mm. Net P runs from a pad in the pocket out through the opening to a pad
 * outside. Net R joins two pads in the pocket, 0.3 mm from its top and bottom walls, on a line between the opening and
 * the pad of P: its straight wire cuts P off, but R can go around the pad of P instead.
 *
 * As in `pocketBoard`, a lattice coarse enough for the whole board cannot pass the opening, if it is 0.85 mm wide, and
 * one over the region of the pocket can. None can if it is narrower than a wire with its clearances, 0.75 mm.
 */
export function blockedPocketBoard(opening: number): string {
  const wall = (x0: number, y0: number, x1: number, y1: number): string => `(keepout "" (rect signal ${x0} ${y0} ${x1} ${y1}))`;
  // The pocket is the inside of x 145..155 mm and y 30..40 mm; its walls are 1 mm thick.
  const walls = [
    wall(144000, 40000, 156000, 41000),
    wall(144000, 29000, 156000, 30000),
    wall(155000, 30000, 156000, 40000),
    wall(144000, 30000, 145000, 35000 - opening / 2),
    wall(144000, 35000 + opening / 2, 145000, 40000),
  ];
  const pads: [string, number, number][] = [
    ['P1', 148000, 35000],
    ['P2', 140000, 35000],
    ['R1', 146500, 39400],
    ['R2', 146500, 30600],
  ];
  const nets = ['P', 'R'];
  return `(pcb blocked (resolution um 10) (unit um)
  (structure (layer F (type signal))
    (boundary (path pcb 0 0 0 300000 0 300000 75000 0 75000 0 0))
    ${walls.join('\n    ')}
    (via V) (rule (width 250) (clearance 250)))
  (placement ${pads.map(([ref, x, y]) => `(component Pad (place ${ref} ${x} ${y} front 0))`).join(' ')})
  (library (image Pad (pin Round 1 0 0)) (padstack Round (shape (circle F 600))) (padstack V (shape (circle F 600))))
  (network ${nets.map((net) => `(net ${net} (pins ${pads.filter(([ref]) => ref.startsWith(net)).map(([ref]) => `${ref}-1`).join(' ')}))`).join(' ')})
  (wiring))`;
}
