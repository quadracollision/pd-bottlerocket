"""Compact SVG layout and obstacle-aware patch cord routing."""

from collections import defaultdict, deque
from dataclasses import dataclass
import heapq
from math import ceil
import textwrap

from .models import NodeSpec, PatchSpec


@dataclass(frozen=True)
class Box:
    x: float
    y: float
    width: float
    height: float

    @property
    def right(self) -> float:
        return self.x + self.width

    @property
    def bottom(self) -> float:
        return self.y + self.height


Point = tuple[float, float]
MARGIN = 30
DRAWING_WIDTH = 800
CLEARANCE = 8


def label_lines(node: NodeSpec, *, pd_style: bool = False) -> list[str]:
    if pd_style and node.kind == "number":
        return [f"{node.value:g}" if node.value is not None else "0"]
    limit = 60 if pd_style else 59 if node.kind == "comment" else 34
    return textwrap.wrap(" ".join(node.display_label.split()), limit) or [node.display_label]


def _size(node: NodeSpec) -> tuple[int, int]:
    lines = label_lines(node)
    width = max(68, 25 + 9 * max(map(len, lines)))
    rows = 17 * len(lines)
    if node.kind == "comment":
        return width, rows + 12
    if node.kind == "slider":
        return max(158, width + 34), rows + 34
    if node.kind in {"toggle", "bang"}:
        return width + 21, max(30, rows + 12)
    if node.kind == "number" and node.value is not None:
        width = max(width, 25 + 9 * len(f"{node.value:g}"))
        rows += 17
    return width, rows + 15


def _layers(spec: PatchSpec) -> dict[int, list[NodeSpec]]:
    """Rank forward flow while leaving feedback loops in nearby rows."""
    forward = defaultdict(list)
    for edge in spec.connections:
        forward[edge.source].append(edge.target)
    visited, active = set(), set()
    reverse_edges = set()

    def visit(node_id):
        visited.add(node_id)
        active.add(node_id)
        for target in forward[node_id]:
            if target in active:
                reverse_edges.add((node_id, target))
            elif target not in visited:
                visit(target)
        active.remove(node_id)

    for node in spec.nodes:
        if node.id not in visited:
            visit(node.id)

    indegree = {n.id: 0 for n in spec.nodes}
    for source, targets in forward.items():
        for target in targets:
            if (source, target) not in reverse_edges:
                indegree[target] += 1
    queue = deque(n.id for n in spec.nodes if indegree[n.id] == 0)
    depth = defaultdict(int)
    while queue:
        source = queue.popleft()
        for target in forward[source]:
            if (source, target) in reverse_edges:
                continue
            depth[target] = max(depth[target], depth[source] + 1)
            indegree[target] -= 1
            if indegree[target] == 0:
                queue.append(target)
    layers = defaultdict(list)
    for node in spec.nodes:
        layers[depth[node.id]].append(node)
    return layers


def _pd_size(node: NodeSpec) -> tuple[int, int]:
    lines = label_lines(node, pd_style=True)
    width = ceil(7.4 * max(3, max(map(len, lines)))) + 4
    if node.kind in {"toggle", "bang"}:
        return 19, 19
    if node.kind == "slider":
        return 128, 19
    return width, 15 * len(lines) + 4


def positions(spec: PatchSpec, top: int, *, pd_style: bool = False) -> dict[str, Box]:
    layers = _layers(spec)
    sizes = {n.id: (_pd_size(n) if pd_style else _size(n)) for n in spec.nodes}
    gap = 22 if pd_style else 30
    rows: list[tuple[list[NodeSpec], int]] = []
    inputs, outputs = spec.ports("inlet"), spec.ports("outlet")
    if inputs:
        rows.append((inputs, sum(sizes[node.id][0] for node in inputs) + gap * (len(inputs) - 1)))
    # X positions retain the author's left/right grouping. Rows follow the
    # actual connections so a raised mixer cannot sit above the clock.
    for rank in sorted(layers):
        band: list[NodeSpec] = []
        width = 0
        for node in sorted(layers[rank], key=lambda n: (n.x is None, n.x or 0)):
            if node.port_name is not None:
                continue
            node_width = sizes[node.id][0]
            if band and width + gap + node_width > DRAWING_WIDTH - 2 * MARGIN:
                rows.append((band, width))
                band, width = [], 0
            width += node_width + (gap if band else 0)
            band.append(node)
        if band:
            rows.append((band, width))
    if outputs:
        rows.append((outputs, sum(sizes[node.id][0] for node in outputs) + gap * (len(outputs) - 1)))

    content_width = max(345, max(width for _, width in rows))
    boxes: dict[str, Box] = {}
    y = top
    for row, width in rows:
        x = MARGIN + round((content_width - width) / 2)
        for node in row:
            w, h = sizes[node.id]
            boxes[node.id] = Box(x, y, w, h)
            x += w + gap
        y += max(sizes[node.id][1] for node in row) + (30 if pd_style else 42)
    return boxes


def port_x(box: Box, index: int, count: int) -> float:
    return round(box.x + box.width * (index + 1) / (max(1, count) + 1), 2)


def pd_port_x(box: Box, index: int, count: int) -> float:
    return box.x + 3 + (int((box.width - 7) * index / (count - 1)) if count > 1 else 0)


def _simplify(points: list[Point]) -> list[Point]:
    result = []
    for point in points:
        if len(result) >= 2:
            a, b = result[-2:]
            if a[0] == b[0] == point[0] or a[1] == b[1] == point[1]:
                result.pop()
        if not result or point != result[-1]:
            result.append(point)
    return result


class _Router:
    """Shortest rectilinear paths on the grid formed by padded box edges."""

    def __init__(self, boxes: dict[str, Box], ends: list[tuple[Point, Point]]):
        pad = CLEARANCE
        obstacles = [(box.x-pad, box.y-pad, box.right+pad, box.bottom+pad) for box in boxes.values()]
        x_vals = {x for pair in ends for x, _ in pair}
        y_vals = {y for pair in ends for _, y in pair}
        x_vals.update((min(a for a, _, _, _ in obstacles)-14, max(c for _, _, c, _ in obstacles)+14))
        y_vals.update((min(b for _, b, _, _ in obstacles)-14, max(d for _, _, _, d in obstacles)+14))
        for left, top, right, bottom in obstacles:
            x_vals.update((left, right))
            y_vals.update((top, bottom))
        self.x, self.y = sorted(x_vals), sorted(y_vals)
        self.x_index = {v: i for i, v in enumerate(self.x)}
        self.y_index = {v: i for i, v in enumerate(self.y)}
        self.blocked_h, self.blocked_v = set(), set()
        self.used_h, self.used_v = defaultdict(int), defaultdict(int)
        for left, top, right, bottom in obstacles:
            l, r = self.x_index[left], self.x_index[right]
            t, b = self.y_index[top], self.y_index[bottom]
            self.blocked_h.update((x, y) for x in range(l, r) for y in range(t + 1, b))
            self.blocked_v.update((x, y) for x in range(l + 1, r) for y in range(t, b))

    def route(self, start: Point, goal: Point) -> list[Point]:
        sx, sy = self.x_index[start[0]], self.y_index[start[1]]
        gx, gy = self.x_index[goal[0]], self.y_index[goal[1]]
        initial = (sx, sy, 1)
        best = {initial: 0.0}
        parents = {}
        queue = [(0.0, 0.0, initial)]
        while queue:
            _, cost, state = heapq.heappop(queue)
            if cost != best[state]:
                continue
            x, y, axis = state
            if (x, y) == (gx, gy):
                points = []
                while True:
                    ix, iy, _ = state
                    points.append((self.x[ix], self.y[iy]))
                    if state == initial:
                        break
                    parent, segment, direction = parents[state]
                    usage = self.used_h if direction == 0 else self.used_v
                    usage[segment] += 1
                    state = parent
                return points[::-1]
            for nx, ny, direction in ((x-1, y, 0), (x+1, y, 0), (x, y-1, 1), (x, y+1, 1)):
                if not (0 <= nx < len(self.x) and 0 <= ny < len(self.y)):
                    continue
                segment = (min(x, nx), min(y, ny))
                blocked = self.blocked_h if direction == 0 else self.blocked_v
                if segment in blocked:
                    continue
                used = self.used_h if direction == 0 else self.used_v
                length = abs(self.x[nx] - self.x[x]) + abs(self.y[ny] - self.y[y])
                candidate = cost + length + (14 if axis != direction else 0)
                candidate += used.get(segment, 0) * (9 + length * 0.55)
                following = (nx, ny, direction)
                if candidate >= best.get(following, float("inf")):
                    continue
                best[following] = candidate
                parents[following] = (state, segment, direction)
                estimate = abs(goal[0] - self.x[nx]) + abs(goal[1] - self.y[ny])
                heapq.heappush(queue, (candidate + estimate, candidate, following))
        raise ValueError("Could not route a patch cord around the diagram boxes")


def patch_cords(spec: PatchSpec, boxes: dict[str, Box], inlets: dict, outlets: dict) -> list[list[Point]]:
    anchors = [
        (
            (port_x(boxes[e.source], e.outlet, outlets[e.source]), boxes[e.source].bottom),
            (port_x(boxes[e.target], e.inlet, inlets[e.target]), boxes[e.target].y),
        )
        for e in spec.connections
    ]
    ends = [((sx, sy + CLEARANCE), (tx, ty - CLEARANCE)) for (sx, sy), (tx, ty) in anchors]
    router = _Router(boxes, ends)
    return [_simplify([source, *router.route(start, end), target])
            for (source, target), (start, end) in zip(anchors, ends)]
