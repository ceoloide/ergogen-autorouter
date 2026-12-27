import type { Diagnostic } from '../dsn/diagnostics.js';
import { contains, intersects } from '../geom/distance.js';
import { type BBox, type Shape, bbox, capsule, circle, region } from '../geom/shapes.js';
import type { Point } from '../geom/point.js';
import { EPS } from '../geom/units.js';
import type { Board, Cutout, Hole, LayerId, NetId, Pad } from './board.js';

type Warn = (code: string, path: string, message: string) => void;

/**
 * Resolves the contradictions of an input that the routed board must tolerate, each with one warning, so that
 * router and verifier read the same answer from the board. The steps build on each other, so their order
 * matters. A normalised board comes back unchanged and without a diagnostic.
 */
export function normaliseBoard(raw: Board): { board: Board; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const warn: Warn = (code, path, message) => {
    diagnostics.push({ severity: 'warning', code, message, path });
  };
  let board = adoptNetlessPads(raw, warn);
  board = exemptOwnOpenings(board, warn);
  board = releaseRuleAreas(board, warn);
  board = releaseOutline(board, warn);
  return { board, diagnostics };
}

/** A piece of copper on one layer. */
interface Copper {
  /** Index into `Board.pads`; null for the input wiring. */
  readonly pad: number | null;
  readonly net: NetId | null;
  readonly layer: LayerId;
  readonly shape: Shape;
  readonly box: BBox;
}

const padCopper = ({ pads }: Board): Copper[] =>
  pads.flatMap(({ id, net, copper }) => copper.map(({ layer, shape }) => ({ pad: id, net, layer, shape, box: bbox(shape) })));

/** The copper of the input wires and vias. A via is on the layers of its padstack. */
function wiringCopper({ wiring, vias }: Board): Copper[] {
  const copper = (net: NetId | null, layer: LayerId, shape: Shape): Copper => ({ pad: null, net, layer, shape, box: bbox(shape) });
  return [
    ...wiring.wires.flatMap(({ net, layer, width, points }) =>
      points.slice(1).map((to, index) => copper(net, layer, capsule(points[index] ?? to, to, width / 2))),
    ),
    ...wiring.vias.flatMap(({ net, at, via }) => {
      const shape = circle(at, (vias[via]?.diameter ?? 0) / 2);
      return (vias[via]?.layers ?? []).map((layer) => copper(net, layer, shape));
    }),
  ];
}

/** The copper that intersects `shape`. The boxes only save time: they reject most of the copper cheaply. */
function touching(copper: readonly Copper[], shape: Shape): Copper[] {
  const { minX, minY, maxX, maxY } = bbox(shape);
  return copper.filter(
    ({ box, shape: other }) =>
      box.minX <= maxX + EPS && box.maxX >= minX - EPS && box.minY <= maxY + EPS && box.maxY >= minY - EPS && intersects(shape, other),
  );
}

/** The net in the list if there is exactly one, whatever else is net-less. */
function onlyNet(nets: readonly (NetId | null)[]): NetId | null {
  const distinct = new Set(nets.filter((net) => net !== null));
  const [net] = distinct;
  return distinct.size === 1 && net !== undefined ? net : null;
}

const nameOf = (board: Board, net: NetId): string => `net "${board.nets[net]?.name}"`;

/**
 * A net-less pad whose copper meets that of exactly one net joins the net. The copper is that of pads and of
 * the input wiring. A plane does not count: its polygon also covers the pads that it must keep clear of.
 */
function adoptNetlessPads(board: Board, warn: Warn): Board {
  const netOf = board.pads.map(({ net }) => net);
  const copper = [...padCopper(board), ...wiringCopper(board)];
  const netless = board.pads
    .filter(({ net }) => net === null)
    .map((pad) => ({
      pad,
      touched: pad.copper.flatMap(({ layer, shape }) => touching(copper, shape).filter((other) => other.layer === layer)),
    }));

  // A pad that has joined a net is copper of that net for the next pad. All pads of a round are judged
  // before any of them joins, so the order of the pads does not matter.
  for (;;) {
    const joining = netless.flatMap(({ pad, touched }) => {
      if (netOf[pad.id] !== null) return [];
      const net = onlyNet(touched.map((other) => (other.pad === null ? other.net : (netOf[other.pad] ?? null))));
      return net === null ? [] : [{ pad, net }];
    });
    if (joining.length === 0) break;
    for (const { pad, net } of joining) {
      netOf[pad.id] = net;
      warn('netless-pad-adopted', 'pcb/placement/component/place', `pad "${pad.pin}" of "${pad.ref}" has no net but overlaps copper of ${nameOf(board, net)}: it joins that net`);
    }
  }

  return {
    ...board,
    pads: board.pads.map((pad) => {
      const net = netOf[pad.id] ?? null;
      return net === pad.net ? pad : { ...pad, net, adopted: true };
    }),
    nets: board.nets.map((net) => ({
      ...net,
      pads: [...net.pads, ...netless.filter(({ pad }) => netOf[pad.id] === net.id).map(({ pad }) => pad.id)],
    })),
  };
}

/**
 * The board as new wires and vias must see it: each adopted pad is without a net again. The adoption explains copper
 * that already overlaps in the input, but KiCad has no net for the pad, so new copper that touches it is a short.
 */
export function withoutAdoption(board: Board): Board {
  if (!board.pads.some(({ adopted }) => adopted)) return board;
  return {
    ...board,
    pads: board.pads.map(({ adopted, ...pad }) => (adopted ? { ...pad, net: null } : pad)),
    nets: board.nets.map((net) => ({ ...net, pads: net.pads.filter((pad) => !board.pads[pad]?.adopted) })),
  };
}

/** The points that span a skeleton: its centre, the ends of its spine, or the corners of its region. */
function spanOf({ skeleton }: Shape): readonly Point[] {
  if (skeleton.kind === 'point') return [skeleton.at];
  if (skeleton.kind === 'segment') return [skeleton.a, skeleton.b];
  return skeleton.rings.flatMap(({ points }) => points);
}

/**
 * A hole or cutout that meets the pad copper of exactly one net, and lies in it, is the drill or slot of those pads:
 * a hole has its centre in the copper, a cutout all its corners. KiCad writes an unplated hole as a circle that is
 * wider than the drill by the clearance, so the circle of a hole beside a pad can meet the pad without being its drill.
 */
function exemptOwnOpenings(board: Board, warn: Warn): Board {
  const copper = padCopper(board);
  const exempt = <T extends Hole | Cutout>(openings: readonly T[], what: string, path: string): T[] =>
    openings.map((opening, index) => {
      if (opening.exemptNet !== null) return opening;
      const touched = touching(copper, opening.shape);
      const net = onlyNet(touched.map((pad) => pad.net));
      if (net === null || !spanOf(opening.shape).every((p) => touched.some((pad) => pad.net === net && contains(pad.shape, p)))) return opening;
      warn(`${what}-exempt`, path, `${what} ${index} lies in pads of ${nameOf(board, net)} and meets no other net: it does not obstruct that net`);
      return { ...opening, exemptNet: net };
    });
  return {
    ...board,
    holes: exempt(board.holes, 'hole', 'pcb/library/image/keepout'),
    cutouts: exempt(board.cutouts, 'cutout', 'pcb/structure/keepout'),
  };
}

/**
 * The pads that a wire may have to reach: those of a net with at least two pads and input vias together, as each of them
 * needs connecting (`needsConnection`).
 */
function connectedPads({ pads, nets, wiring }: Board): Pad[] {
  const inputVias = nets.map(() => 0);
  for (const { net } of wiring.vias) if (net !== null) inputVias[net] = (inputVias[net] ?? 0) + 1;
  return pads.filter(({ net }) => net !== null && (nets[net]?.pads.length ?? 0) + (inputVias[net] ?? 0) >= 2);
}

/**
 * A rule area over the centre of a connected pad would make the pad unreachable. One that blocks only vias does not:
 * a wire can still reach the pad.
 */
function releaseRuleAreas(board: Board, warn: Warn): Board {
  const connected = connectedPads(board);
  return {
    ...board,
    ruleAreas: board.ruleAreas.map((area, index) => {
      if (!area.enforced || area.blocks === 'vias') return area;
      const pad = connected.find(({ center, copper }) => copper.some(({ layer }) => layer === area.layer) && contains(area.shape, center));
      if (pad === undefined) return area;
      warn('rule-area-not-enforced', 'pcb/structure/keepout', `rule area ${index} contains the centre of pad "${pad.pin}" of "${pad.ref}": it is not enforced`);
      return { ...area, enforced: false };
    }),
  };
}

/** An outline with all the copper of a connected pad outside it is not the limit of the routing. */
function releaseOutline(board: Board, warn: Warn): Board {
  const { outline } = board;
  if (outline === null || !outline.enforced || outline.shape.skeleton.kind !== 'region') return board;
  // The outline is an inverted region: its rings are the board.
  const inside = region(outline.shape.skeleton.rings);
  const pad = connectedPads(board).find(({ copper }) => copper.every(({ shape }) => !intersects(shape, inside)));
  if (pad === undefined) return board;
  warn('outline-not-enforced', 'pcb/structure/boundary', `pad "${pad.pin}" of "${pad.ref}" lies wholly outside the outline: the outline is not enforced`);
  return { ...board, outline: { ...outline, enforced: false } };
}
