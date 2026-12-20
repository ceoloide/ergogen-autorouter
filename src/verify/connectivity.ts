import { intersects } from '../geom/distance.js';
import { type Shape, bbox, capsule, circle } from '../geom/shapes.js';
import { EPS } from '../geom/units.js';
import { type Board, type LayerId, type NetComponent, type NetConnectivity, type NetId, type Wiring, needsConnection } from '../model/board.js';

/** A pad, plane, wire or via. All of its copper is connected, also across layers: a via joins those of its padstack. */
interface Item {
  /** The list of `NetComponent` that holds `index`. */
  readonly list: keyof NetComponent;
  readonly index: number;
  readonly net: NetId | null;
  readonly copper: readonly { readonly layer: LayerId; readonly shape: Shape }[];
}

/** An item in a union-find forest. Two items are connected iff they have the same root. */
class Node {
  parent: Node = this;
  constructor(readonly item: Item) {}

  root(): Node {
    let node: Node = this;
    while (node.parent !== node) {
      node.parent = node.parent.parent;
      node = node.parent;
    }
    return node;
  }
}

/**
 * The connected components of every net: one entry per net, in net order. Two items of a net are connected
 * iff their copper touches or overlaps on a layer. A component that `needsConnection` does not hold is listed but
 * needs no routing.
 * Throws `RangeError` if `routed` refers to a net or via padstack that the board does not have.
 */
export function netConnectivity(board: Board, routed: Wiring): readonly NetConnectivity[] {
  const itemsOfNet = board.nets.map((): Item[] => []);
  for (const item of itemsOf(board, routed)) {
    if (item.net === null) continue;
    const items = itemsOfNet[item.net];
    if (items === undefined) throw new RangeError(`the wiring refers to net ${item.net}, which the board does not have`);
    items.push(item);
  }
  return itemsOfNet.map((items, net) => {
    const components = componentsOf(items);
    return { net, components, unrouted: Math.max(0, components.filter(needsConnection).length - 1) };
  });
}

function itemsOf(board: Board, routed: Wiring): Item[] {
  return [
    ...board.pads.map(({ net, copper }, index): Item => ({ list: 'pads', index, net, copper })),
    ...board.planes.map(({ net, layer, shape }, index): Item => ({ list: 'planes', index, net, copper: [{ layer, shape }] })),
    ...wiringItems(board, board.wiring, 'inputWires', 'inputVias'),
    ...wiringItems(board, routed, 'routedWires', 'routedVias'),
  ];
}

function wiringItems({ vias: padstacks }: Board, { wires, vias }: Wiring, wireList: Item['list'], viaList: Item['list']): Item[] {
  return [
    ...wires.map(({ net, layer, width, points }, index): Item => {
      const copper = points.slice(1).map((to, segment) => ({ layer, shape: capsule(points[segment] ?? to, to, width / 2) }));
      return { list: wireList, index, net, copper };
    }),
    ...vias.map(({ net, at, via }, index): Item => {
      const padstack = padstacks[via];
      if (padstack === undefined) throw new RangeError(`the wiring refers to via padstack ${via}, which the board does not have`);
      const shape = circle(at, padstack.diameter / 2);
      return { list: viaList, index, net, copper: padstack.layers.map((layer) => ({ layer, shape })) };
    }),
  ];
}

/** The components of the items of one net, in the order of their first items. */
function componentsOf(items: readonly Item[]): NetComponent[] {
  const nodes = items.map((item) => new Node(item));
  connectTouching(nodes);
  const components = new Map<Node, Record<keyof NetComponent, number[]>>();
  for (const node of nodes) {
    const root = node.root();
    const component = components.get(root) ?? { pads: [], planes: [], inputWires: [], inputVias: [], routedWires: [], routedVias: [] };
    component[node.item.list].push(node.item.index);
    components.set(root, component);
  }
  return [...components.values()];
}

function connectTouching(nodes: readonly Node[]): void {
  // From left to right, so that a piece is compared only with those that start before it ends.
  const pieces = nodes
    .flatMap((node) => node.item.copper.map(({ layer, shape }) => ({ node, layer, shape, box: bbox(shape) })))
    .sort((a, b) => a.box.minX - b.box.minX);
  pieces.forEach((a, index) => {
    for (let next = index + 1; next < pieces.length; next++) {
      const b = pieces[next];
      if (b === undefined || b.box.minX > a.box.maxX + EPS) break;
      if (a.layer !== b.layer || a.box.minY > b.box.maxY + EPS || b.box.minY > a.box.maxY + EPS) continue;
      const rootA = a.node.root();
      const rootB = b.node.root();
      if (rootA !== rootB && intersects(a.shape, b.shape)) rootB.parent = rootA;
    }
  });
}
