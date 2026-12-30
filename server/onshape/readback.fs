function(context is Context, queries)
{
    // Reads a Part Studio back for Junction and returns one string of JSON (docs: section 3 of the link's contract).
    // It changes nothing. Lengths in mm, in the studio's frame. The boards are listed in a variable the Junction board
    // feature sets; what a body is stands in its attribute "junction", with the data it was built from.
    const NEAR = 5e-5;          // mm: closer than this is the same place (the data has four decimals)
    const STRAIGHT = 2e-7;      // of a unit vector

    // ---- text
    const num = function(value, digits)
        {
            const rounded = round(value * 10 ^ digits) / 10 ^ digits;
            return "" ~ (rounded == 0 ? 0 : rounded);
        };
    const list = function(items) { return "[" ~ join(items, ",") ~ "]"; };
    const nums = function(values) { return list(mapArray(values, function(v) { return num(v, 4); })); };
    const text = function(value)
        {
            var out = "";
            for (var c in splitIntoCharacters("" ~ value))
                out = out ~ (c == "\"" ? "\\\"" : c == "\\" ? "\\\\" : c == "\n" || c == "\r" || c == "\t" ? " " : c);
            return "\"" ~ out ~ "\"";
        };
    const mm = function(value) { return value / millimeter; };
    const point = function(p) { return [mm(p[0]), mm(p[1]), mm(p[2])]; };

    // ---- bodies and faces
    const markOf = function(entity, name) { return try silent(getAttribute(context, { "entity" : entity, "name" : name })); };
    // the flat faces of a body that Junction numbered: { i, n : outward normal, p : a point on it, face }
    const planes = function(body)
        {
            var out = [];
            for (var face in evaluateQuery(context, qGeometry(qOwnedByBody(body, EntityType.FACE), GeometryType.PLANE)))
            {
                const i = markOf(face, "junctionFace");
                if (!(i is number))
                    continue;
                const at = evFaceTangentPlane(context, { "face" : face, "parameter" : vector(0.5, 0.5) });
                out = append(out, { "i" : i, "n" : at.normal, "p" : point(at.origin) });
            }
            return out;
        };
    // a rounded side stands for the straight line between its ends: that plane, its outward normal as the data has it.
    // It serves parts that have no two flat sides to tell their place by (a crystal, a round can).
    const chords = function(body, d)
        {
            var out = [];
            for (var face in evaluateQuery(context, qGeometry(qOwnedByBody(body, EntityType.FACE), GeometryType.CYLINDER)))
            {
                const i = markOf(face, "junctionFace");
                if (!(i is number) || i < 0 || i >= size(d.edge) || size(d.edge[i]) != 4)
                    continue;
                const at = evFaceTangentPlanes(context, { "face" : face, "parameters" : [vector(0, 0.5), vector(0.5, 0.5), vector(1, 0.5)] });
                const p = point(at[0].origin);
                const m = point(at[1].origin);
                const q = point(at[2].origin);
                const a = d.edge[i == 0 ? size(d.edge) - 1 : i - 1];
                const b = d.edge[i];
                const length = norm(vector(b[0] - a[0], b[1] - a[1]));
                const u = (b[1] - a[1]) / length;
                const v = -(b[0] - a[0]) / length;
                const chord = vector(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
                var n = vector(m[0] - (p[0] + q[0]) / 2, m[1] - (p[1] + q[1]) / 2, m[2] - (p[2] + q[2]) / 2);
                if (length == 0 || norm(chord) < NEAR || norm(n) < NEAR)
                    continue;
                n = normalize(n - chord * (dot(n, chord) / dot(chord, chord)));
                if (u * (b[2] - a[0]) + v * (b[3] - a[1]) < 0)
                    n = -n;
                out = append(out, { "i" : i, "n" : n, "p" : p, "q" : q, "a" : a, "b" : b, "u" : u, "v" : v, "length" : length });
            }
            return out;
        };
    const planeText = function(f) { return "[" ~ f.i ~ "," ~ num(f.n[0], 7) ~ "," ~ num(f.n[1], 7) ~ "," ~ num(f.n[2], 7) ~ "," ~ num(f.p[0], 4) ~ "," ~ num(f.p[1], 4) ~ "," ~ num(f.p[2], 4) ~ "]"; };
    // edge i of a loop of the data: { a, b, length, u, v : outward normal } in the loop's own frame; undefined for arcs
    const flatEdge = function(edge, i)
        {
            if (!(edge is array) || i < 0 || i >= size(edge) || size(edge[i]) != 2)
                return undefined;
            const a = edge[i == 0 ? size(edge) - 1 : i - 1];
            const b = edge[i];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const length = sqrt(dx * dx + dy * dy);
            return length == 0 ? undefined : { "a" : a, "b" : b, "length" : length, "u" : dy / length, "v" : -dx / length };
        };
    const boundsOf = function(body) { return evBox3d(context, { "topology" : body, "tight" : true }); };

    // ---- edges
    const curve = function(edge)
        {
            const what = evCurveDefinition(context, { "edge" : edge });
            const ends = evEdgeTangentLines(context, { "edge" : edge, "parameters" : [0, 0.5, 1] });
            const a = point(ends[0].origin);
            const m = point(ends[1].origin);
            const b = point(ends[2].origin);
            if (what is Line)
                return ["L", a[0], a[1], b[0], b[1]];
            if (what is Circle && abs(abs(what.coordSystem.zAxis[2]) - 1) < STRAIGHT)
            {
                if (abs(a[0] - b[0]) < NEAR && abs(a[1] - b[1]) < NEAR)
                    return ["C", mm(what.coordSystem.origin[0]), mm(what.coordSystem.origin[1]), mm(what.radius)];
                return ["A", a[0], a[1], b[0], b[1], m[0], m[1]];
            }
            var out = ["S"];
            for (var at in evEdgeTangentLines(context, { "edge" : edge, "parameters" : mapArray(range(0, 16), function(i) { return i / 16; }) }))
                out = concatenateArrays([out, [mm(at.origin[0]), mm(at.origin[1])]]);
            return out;
        };
    // the edges around the flat faces that look up (or down) at a height; an edge between two of them is no border
    const rim = function(bodies, z, up)
        {
            var count = {};
            var edges = [];
            for (var face in evaluateQuery(context, qParallelPlanes(qGeometry(qOwnedByBody(bodies, EntityType.FACE), GeometryType.PLANE), vector(0, 0, 1), true)))
            {
                const at = evFaceTangentPlane(context, { "face" : face, "parameter" : vector(0.5, 0.5) });
                if (abs(mm(at.origin[2]) - z) > NEAR || (at.normal[2] > 0) != up)
                    continue;
                for (var edge in evaluateQuery(context, qAdjacent(face, AdjacencyType.EDGE, EntityType.EDGE)))
                {
                    const id = transientQueriesToStrings(edge);
                    count[id] = (count[id] == undefined ? 0 : count[id]) + 1;
                    if (count[id] == 1)
                        edges = append(edges, edge);
                }
            }
            var out = [];
            for (var edge in edges)
            {
                if (count[transientQueriesToStrings(edge)] == 1)
                    out = append(out, curve(edge));
            }
            return out;
        };
    const curveText = function(c)
        {
            return "[\"" ~ c[0] ~ "\"," ~ join(mapArray(subArray(c, 1), function(v) { return num(v, 4); }), ",") ~ "]";
        };
    const curves = function(all) { return list(mapArray(all, curveText)); };

    // ---- which board
    const boards = getVariable(context, "junctionBoards", []);
    const marked = evaluateQuery(context, qBodyType(qHasAttribute(qEverything(EntityType.BODY), "junction"), BodyType.SOLID));
    var info = { "id" : "", "seq" : 0, "status" : "missing", "problems" : [], "hidden" : [] };
    if (size(boards) > 0)
        info = boards[0];
    var problems = info.problems;
    if (size(boards) > 1)
        problems = append(problems, { "k" : "", "t" : "This Part Studio holds " ~ size(boards) ~ " Junction boards. Only the first one is linked." });

    // ---- what is there, in the order of the bodies
    var owner = info.id;
    var pcbs = [];
    var parts = {};             // key -> the bodies that carry it
    var order = [];
    var keepouts = [];
    for (var body in marked)
    {
        const mark = markOf(body, "junction");
        if (!(mark is map))
            continue;
        if (mark.t == "keepout" && mark.k == "")
        {
            keepouts = append(keepouts, { "body" : body, "mark" : mark });
            continue;
        }
        if (owner == "")
            owner = mark.b;     // a board that came in by Derived
        if (mark.b != owner)
            continue;
        if (mark.t == "pcb")
            pcbs = append(pcbs, { "body" : body, "mark" : mark });
        else if (mark.t == "keepout")
            keepouts = append(keepouts, { "body" : body, "mark" : mark });
        else if (mark.t == "part")
        {
            if (parts[mark.k] == undefined)
                order = append(order, mark.k);
            parts[mark.k] = append(parts[mark.k] == undefined ? [] : parts[mark.k], { "body" : body, "mark" : mark });
        }
    }

    // ---- the board
    var pcbText = "{\"n\":0,\"z\":[0,0],\"top\":[],\"bottom\":[],\"sides\":[]}";
    if (size(pcbs) > 0)
    {
        const bodies = qUnion(mapArray(pcbs, function(p) { return p.body; }));
        const around = boundsOf(bodies);
        const z0 = mm(around.minCorner[2]);
        const z1 = mm(around.maxCorner[2]);
        // the longest sides tell best whether the whole board was moved
        var sides = [];
        for (var pcb in pcbs)
        {
            for (var f in planes(pcb.body))
            {
                const was = flatEdge(pcb.mark.d.edge, f.i);
                if (was != undefined)
                {
                    f.length = was.length;
                    sides = append(sides, f);
                }
            }
        }
        sides = sort(sides, function(p, q) { return q.length - p.length; });
        if (size(sides) > 12)
            sides = resize(sides, 12);
        pcbText = "{\"n\":" ~ size(pcbs) ~ ",\"z\":" ~ nums([z0, z1]) ~ ",\"top\":" ~ curves(rim(bodies, z1, true)) ~ ",\"bottom\":" ~ curves(rim(bodies, z0, false))
            ~ ",\"sides\":" ~ list(mapArray(sides, planeText)) ~ "}";
    }

    const same2 = function(a, b) { return abs(a[0] - b[0]) < NEAR && abs(a[1] - b[1]) < NEAR; };

    // ---- the parts: 0 = where Junction put it, else its top (or bottom) and two sides
    const readPart = function(body, mark)
        {
            const d = mark.d;
            const top = d.side != "bottom";
            const turn = d.rot * degree;
            const x = [cos(turn), sin(turn)];
            const y = top ? [-x[1], x[0]] : [x[1], -x[0]];
            const z = top ? 1 : -1;
            const height = top ? mark.z : 0;
            var caps = [];
            var sides = [];
            var same = true;
            for (var f in planes(body))
            {
                if (f.i < 0)
                {
                    // f is where it was built when it looks the same way and lies in the same plane
                    const out = f.i == -1 ? z : -z;
                    const at = f.i == -1 ? height + z * d.h : height;
                    f.same = abs(f.n[2] - out) < STRAIGHT && abs(f.n[0]) < STRAIGHT && abs(f.n[1]) < STRAIGHT && abs(f.p[2] - at) < NEAR;
                    caps = append(caps, f);
                    continue;
                }
                const e = flatEdge(d.edge, f.i);
                if (e == undefined)
                    continue;
                const n = [e.u * x[0] + e.v * y[0], e.u * x[1] + e.v * y[1]];
                const off = n[0] * (f.p[0] - d.x) + n[1] * (f.p[1] - d.y) - (e.u * e.a[0] + e.v * e.a[1]);
                f.same = abs(f.n[0] - n[0]) < STRAIGHT && abs(f.n[1] - n[1]) < STRAIGHT && abs(f.n[2]) < STRAIGHT && abs(off) < NEAR;
                f.length = e.length;
                f.u = e.u;
                f.v = e.v;
                sides = append(sides, f);
            }
            // the top before the bottom, the longest sides first, and the second one not parallel to the first
            caps = sort(caps, function(p, q) { return q.i - p.i; });
            sides = sort(sides, function(p, q) { return q.length - p.length; });
            var chosen = size(caps) > 0 ? [caps[0]] : [];
            var first = undefined;
            var second = undefined;
            for (var f in sides)
            {
                if (first == undefined)
                    first = f;
                else if (second == undefined && abs(first.u * f.v - first.v * f.u) > 0.17)
                    second = f;
            }
            if (second == undefined)
            {
                const place = function(p) { return [d.x + p[0] * x[0] + p[1] * y[0], d.y + p[0] * x[1] + p[1] * y[1]]; };
                for (var f in chords(body, d))
                {
                    const a = place(f.a);
                    const b = place(f.b);
                    f.same = (same2(f.p, a) && same2(f.q, b)) || (same2(f.p, b) && same2(f.q, a));
                    // two round sides that look the same way (a can in two halves) can still say that nothing moved
                    if (first == undefined)
                        first = f;
                    else if (second == undefined && (abs(first.u * f.v - first.v * f.u) > 0.17 || (first.same && f.same)))
                        second = f;
                }
            }
            for (var f in [first, second])
            {
                if (f != undefined)
                    chosen = append(chosen, f);
            }
            for (var f in chosen)
                same = same && f.same;
            return { "same" : same && size(caps) > 0 && second != undefined, "text" : list(mapArray(chosen, planeText)) };
        };
    var partTexts = [];
    for (var key in order)
    {
        var read = undefined;
        for (var one in parts[key])
        {
            var now = try silent(readPart(one.body, one.mark));
            if (now == undefined)
                now = { "same" : false, "text" : "[]" };
            if (read == undefined || now.same)
                read = now;
            if (now.same)
                break;
        }
        partTexts = append(partTexts, "[" ~ text(key) ~ "," ~ (read.same ? "0" : read.text) ~ "]");
    }

    // ---- the keep-outs
    var keepoutTexts = mapArray(info.hidden, function(k) { return "{\"k\":" ~ text(k) ~ ",\"same\":1}"; });
    for (var keepout in keepouts)
    {
        const mark = keepout.mark;
        const around = boundsOf(keepout.body);
        const z0 = mm(around.minCorner[2]);
        const z1 = mm(around.maxCorner[2]);
        const edges = rim(keepout.body, z1, true);
        const d = mark.d;
        if (d is map)
        {
            var same = abs(z0 - d.z0) < NEAR && abs(z1 - d.z1) < NEAR;
            if (d.edge is array)
            {
                // every edge of the data is there, and nothing else
                var found = 0;
                var wanted = 0;
                var from = d.edge[size(d.edge) - 1];
                for (var to in d.edge)
                {
                    if (!same)
                        break;
                    if (!same2(from, to))
                    {
                        wanted += 1;
                        for (var e in edges)
                        {
                            if (e[0] != "L" && e[0] != "A")
                                continue;
                            if ((same2([e[1], e[2]], from) && same2([e[3], e[4]], to)) || (same2([e[1], e[2]], to) && same2([e[3], e[4]], from)))
                            {
                                found += 1;
                                break;
                            }
                        }
                    }
                    from = to;
                }
                same = same && found == wanted && size(edges) == wanted;
            }
            if (same)
            {
                keepoutTexts = append(keepoutTexts, "{\"k\":" ~ text(mark.k) ~ ",\"same\":1}");
                continue;
            }
        }
        keepoutTexts = append(keepoutTexts, "{\"k\":" ~ text(mark.k) ~ (mark.k == "" ? ",\"id\":" ~ text(mark.id) : "")
                ~ ",\"name\":" ~ text(d is map ? d.name : mark.n) ~ ",\"kind\":" ~ text(d is map ? d.kind : mark.kind)
                ~ ",\"z\":" ~ nums([z0, z1]) ~ ",\"edge\":" ~ curves(edges) ~ "}");
    }

    // ---- everything else that is solid: the enclosure
    var otherTexts = [];
    for (var body in evaluateQuery(context, qSubtraction(qBodyType(qEverything(EntityType.BODY), BodyType.SOLID), qHasAttribute(qEverything(EntityType.BODY), "junction"))))
    {
        if (size(otherTexts) >= 50)
            break;
        const around = boundsOf(body);
        const name = try silent(getProperty(context, { "entity" : body, "propertyType" : PropertyType.NAME }));
        otherTexts = append(otherTexts, "{\"id\":" ~ text(transientQueriesToStrings(body)) ~ (name is string && name != "" ? ",\"name\":" ~ text(name) : "")
                ~ ",\"box\":" ~ nums(concatenateArrays([point(around.minCorner), point(around.maxCorner)])) ~ "}");
    }

    return "{\"v\":1,\"seq\":" ~ info.seq ~ ",\"status\":" ~ text(info.status)
        ~ ",\"problems\":" ~ list(mapArray(problems, function(p) { return "{\"k\":" ~ text(p.k) ~ ",\"t\":" ~ text(p.t) ~ "}"; }))
        ~ ",\"pcb\":" ~ pcbText ~ ",\"parts\":" ~ list(partTexts) ~ ",\"keepouts\":" ~ list(keepoutTexts) ~ ",\"others\":" ~ list(otherTexts) ~ "}";
}
