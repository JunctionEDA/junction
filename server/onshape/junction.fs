FeatureScript {{STD}};
// Junction's features for Onshape. Junction writes this tab: what is changed here is lost at its next update.
//   Junction board      builds the circuit board, its parts and its keep-outs from the data tab Junction writes
//   Junction keep-out   an area that has to stay free on the board, for Junction to take over
//   Junction move part  moves, turns or flips a part and keeps it on the board
import(path : "onshape/std/common.fs", version : "{{STD}}.0");
BoardData::import(path : "{{DATA_EID}}", version : "{{DATA_MV}}");

// The data format these features know: "junction-board/1".
const FORMAT = "junction-board/";
const FORMAT_VERSION = 1;
// What is smaller than this (in millimetres) is no edge, no height and no bow of an arc.
const TINY = 0.002;
const MIN_HEIGHT = 0.01;
// Every board of this Part Studio, for the script that reads the changes back.
const BOARDS = "junctionBoards";

const BOARD_COLOR = color(0.07, 0.36, 0.22);
const PART_COLOR = color(0.25, 0.27, 0.3);
const KEEPOUT_COLOR = color(0.86, 0.2, 0.18, 0.3);

export enum KeepoutKind
{
    annotation { "Name" : "Parts" }
    COMPONENT,
    annotation { "Name" : "Tracks, vias and copper" }
    ROUTE,
    annotation { "Name" : "Vias" }
    VIA
}

export enum KeepoutSide
{
    annotation { "Name" : "Top" }
    TOP,
    annotation { "Name" : "Bottom" }
    BOTTOM,
    annotation { "Name" : "Both" }
    BOTH
}

const KIND_KEY = { KeepoutKind.COMPONENT : "component", KeepoutKind.ROUTE : "route", KeepoutKind.VIA : "via" };

export const KEEPOUT_HEIGHT_BOUNDS =
{
    (millimeter) : [0.1, 10.0, 1000.0],
    (centimeter) : 1.0,
    (meter)      : 0.01,
    (inch)       : 0.4,
    (foot)       : 0.03,
    (yard)       : 0.01
} as LengthBoundSpec;

export const TURN_BOUNDS =
{
    (degree) : [-360.0, 0.0, 360.0],
    (radian) : 0.0
} as AngleBoundSpec;

// ------------------------------------------------------------------------------------------------ Junction board

/**
 * The board of the data tab: one body for the board with its holes and cutouts, one for every part, see-through ones
 * for the keep-outs. An item that cannot be built is left out and named in the feature's warning.
 *
 * Every part and keep-out gets a sketch and an extrude of its own (two operations), named after its key. One sketch for
 * all would need fewer, but outlines that touch or overlap would cut each other up there, and one bad outline would take
 * the others with it. The holes and cutouts share one sketch, one extrude and one boolean.
 */
annotation { "Feature Type Name" : "Junction board",
             "Feature Type Description" : "The circuit board from Junction, with its parts and keep-outs. It follows the board whenever Junction sends a new version." }
export const junctionBoard = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Keep-outs", "Default" : true,
                     "Description" : "Shows the areas that have to stay free as see-through bodies." }
        definition.keepouts is boolean;

        annotation { "Name" : "Mate connectors", "Default" : true,
                     "Description" : "Puts a mate connector at the centre of every mounting hole and at the board's origin." }
        definition.connectors is boolean;
    }
    {
        const data = BoardData::BLOB_DATA.jsonData;
        const problems = new box([]);
        var status = "ok";

        if (!(data is map) || !(data.format is string) || !startsWith(data.format, FORMAT))
        {
            status = "error";
            tell(problems, "", "The data tab holds no Junction board. Send the board from Junction again.");
        }
        else if (formatVersion(data.format) != FORMAT_VERSION)
        {
            status = "error";
            tell(problems, "", "This board was written by a newer version of Junction. Update Junction, then send the board again.");
        }
        else
        {
            buildAll(context, id, data, definition, problems);
        }

        const hidden = definition.keepouts || status == "error" ? [] : mapArray(listOf(data.keepouts), function(k) { return textOf(k.key); });
        setVariable(context, BOARDS, append(getVariable(context, BOARDS, []), {
                        "id" : idText(id),
                        "seq" : data is map && data.seq is number ? data.seq : 0,
                        "status" : status,
                        "problems" : problems[],
                        "hidden" : hidden }), "Junction: the boards of this Part Studio");
        report(context, id, problems[], data is map ? listOf(data.notes) : []);
    }, { "keepouts" : true, "connectors" : true });

function buildAll(context is Context, id is Id, data is map, definition is map, problems is box)
{
    const pcb = data.pcb is map ? data.pcb : {};
    const t = pcb.t is number && pcb.t > MIN_HEIGHT ? pcb.t : 1.6;
    const owner = idText(id);

    buildPcb(context, id, data, pcb, t, owner, problems);
    const board = qBodyType(qCreatedBy(id + "pcb", EntityType.BODY), BodyType.SOLID);

    const ids = new box({});
    for (var part in listOf(data.parts))
    {
        if (part is map)
            buildPart(context, id + "part" + freshId(ids, textOf(part.key)), part, t, owner, problems);
    }
    paint(context, qBodyType(qCreatedBy(id + "part", EntityType.BODY), BodyType.SOLID), PART_COLOR);

    if (definition.keepouts)
    {
        ids[] = {};
        for (var keepout in listOf(data.keepouts))
        {
            if (keepout is map)
                buildKeepout(context, id + "keepout" + freshId(ids, textOf(keepout.key)), keepout, owner, problems);
        }
        paint(context, qBodyType(qCreatedBy(id + "keepout", EntityType.BODY), BodyType.SOLID), KEEPOUT_COLOR);
    }

    if (definition.connectors && !isQueryEmpty(context, board))
    {
        connector(context, id + "connector" + "origin", board, vector(0, 0, 0));
        ids[] = { "origin" : true };
        for (var hole in listOf(data.holes))
        {
            if (hole is map && isNumbers([hole.x, hole.y]))
                connector(context, id + "connector" + freshId(ids, textOf(hole.key)), board, vector(hole.x, hole.y, t));
        }
    }

    const sketches = qSketchFilter(qCreatedBy(id, EntityType.BODY), SketchObject.YES);
    if (!isQueryEmpty(context, sketches))
        opDeleteBodies(context, id + "sketches", { "entities" : sketches });
}

/** The board: its outline, then all holes and cutouts cut out of it at once. */
function buildPcb(context is Context, id is Id, data is map, pcb is map, t is number, owner is string, problems is box)
{
    const key = textOf(pcb.key);
    const name = data.board is string && data.board != "" ? data.board : "Board";
    if (!(pcb.circle is array) && size(listOf(pcb.edge)) == 0)
        return;     // a board without an outline yet

    const outline = readLoop(pcb);
    if (outline == undefined)
    {
        tell(problems, key, "The board's outline is not complete.");
        return;
    }
    const pcbId = id + "pcb";
    const base = plane(vector(0, 0, 0) * millimeter, vector(0, 0, 1), vector(1, 0, 0));
    if (!extrudeLoop(context, pcbId, outline, base, t))
    {
        tell(problems, key, "The board's outline touches or crosses itself, so the board could not be built.");
        return;
    }
    const board = qBodyType(qCreatedBy(pcbId, EntityType.BODY), BodyType.SOLID);
    markBody(context, board, name, { "k" : key, "t" : "pcb", "b" : owner, "d" : pcb });
    markFaces(context, pcbId, outline, base, t);
    paint(context, board, BOARD_COLOR);

    // one sketch, one extrude and one boolean for everything that is cut out
    const ids = new box({});
    var cuts = [];
    for (var hole in listOf(data.holes))
    {
        if (!(hole is map) || !isNumbers([hole.x, hole.y, hole.d]) || hole.d < MIN_HEIGHT)
            tell(problems, textOf(hole is map ? hole.key : undefined), label(hole, "A hole") ~ " has no usable size.");
        else
            cuts = append(cuts, { "key" : textOf(hole.key), "name" : label(hole, "A hole"), "id" : freshId(ids, textOf(hole.key)),
                            "loop" : [{ "i" : 0, "n" : "round", "c" : [hole.x, hole.y], "r" : hole.d / 2 }] });
    }
    for (var cutout in listOf(data.cutouts))
    {
        const loop = cutout is map ? readLoop(cutout) : undefined;
        if (loop == undefined)
            tell(problems, textOf(cutout is map ? cutout.key : undefined), "The outline of a cutout is not complete.");
        else
            cuts = append(cuts, { "key" : textOf(cutout.key), "name" : "A cutout", "id" : freshId(ids, textOf(cutout.key)), "loop" : loop });
    }
    if (size(cuts) == 0)
        return;
    if (cut(context, id + "cut", cuts, board, t))
        return;
    // together they did not work: one by one, so that only the bad one is missing
    for (var one in cuts)
    {
        if (!cut(context, id + "cutone" + one.id, [one], board, t))
            tell(problems, one.key, one.name ~ " could not be cut out of the board.");
    }
}

function cut(context is Context, id is Id, cuts is array, board is Query, t is number) returns boolean
{
    try silent
    {
        const over = 1;     // the tools stand out of the board on both sides
        const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : plane(vector(0, 0, -over) * millimeter, vector(0, 0, 1), vector(1, 0, 0)) });
        for (var one in cuts)
            drawLoop(sketch, one.id ~ "_", one.loop);
        skSolve(sketch);
        opExtrude(context, id + "extrude", {
                    "entities" : qSketchRegion(id + "sketch"),
                    "direction" : vector(0, 0, 1),
                    "endBound" : BoundingType.BLIND,
                    "endDepth" : (t + 2 * over) * millimeter });
        opBoolean(context, id + "boolean", {
                    "tools" : qBodyType(qCreatedBy(id + "extrude", EntityType.BODY), BodyType.SOLID),
                    "targets" : board,
                    "operationType" : BooleanOperationType.SUBTRACTION });
        return true;
    }
    const left = qBodyType(qCreatedBy(id + "extrude", EntityType.BODY), BodyType.SOLID);
    if (!isQueryEmpty(context, left))
        opDeleteBodies(context, id + "delete", { "entities" : left });
    return false;
}

function buildPart(context is Context, id is Id, part is map, t is number, owner is string, problems is box)
{
    const key = textOf(part.key);
    const name = label(part, "A part");
    const loop = readLoop(part);
    if (loop == undefined || !isNumbers([part.x, part.y, part.rot]))
        return tell(problems, key, name ~ ": its outline is not complete.");
    if (!isNumbers([part.h]) || part.h < MIN_HEIGHT)
        return tell(problems, key, name ~ ": it has no height.");

    // the part's own frame: X as it is turned, Z away from the board
    const top = part.side != "bottom";
    const c = cos(part.rot * degree);
    const s = sin(part.rot * degree);
    const place = plane(vector(part.x, part.y, top ? t : 0) * millimeter, vector(0, 0, top ? 1 : -1), vector(c, s, 0));
    if (!extrudeLoop(context, id, loop, place, part.h))
        return tell(problems, key, name ~ ": its outline touches or crosses itself.");
    markBody(context, qBodyType(qCreatedBy(id, EntityType.BODY), BodyType.SOLID), name, { "k" : key, "t" : "part", "b" : owner, "z" : t, "d" : part });
    markFaces(context, id, loop, place, part.h);
}

function buildKeepout(context is Context, id is Id, keepout is map, owner is string, problems is box)
{
    const key = textOf(keepout.key);
    const name = label(keepout, "Keep-out");
    const loop = readLoop(keepout);
    if (loop == undefined)
        return tell(problems, key, "Keep-out " ~ name ~ ": its outline is not complete.");
    if (!isNumbers([keepout.z0, keepout.z1]) || keepout.z1 - keepout.z0 < MIN_HEIGHT)
        return tell(problems, key, "Keep-out " ~ name ~ ": it has no height.");
    const base = plane(vector(0, 0, keepout.z0) * millimeter, vector(0, 0, 1), vector(1, 0, 0));
    if (!extrudeLoop(context, id, loop, base, keepout.z1 - keepout.z0))
        return tell(problems, key, "Keep-out " ~ name ~ ": its outline touches or crosses itself.");
    markBody(context, qBodyType(qCreatedBy(id, EntityType.BODY), BodyType.SOLID), "Keep-out: " ~ name, { "k" : key, "t" : "keepout", "b" : owner, "d" : keepout });
}

/** A loop drawn on a plane and extruded along its normal. False (and nothing left) when it does not make one body. */
function extrudeLoop(context is Context, id is Id, loop is array, base is Plane, height is number) returns boolean
{
    try silent
    {
        const sketch = newSketchOnPlane(context, id + "sketch", { "sketchPlane" : base });
        drawLoop(sketch, "", loop);
        skSolve(sketch);
        const region = qSketchRegion(id + "sketch");
        if (evaluateQueryCount(context, region) != 1)
            return false;
        opExtrude(context, id + "extrude", {
                    "entities" : region,
                    "direction" : base.normal,
                    "endBound" : BoundingType.BLIND,
                    "endDepth" : height * millimeter });
        return true;
    }
    return false;
}

/** The side a face is on: -1 away from the board (the board's top), -2 on it (its bottom), else the edge that made it. */
function markFaces(context is Context, id is Id, loop is array, base is Plane, height is number)
{
    const made = id + "extrude";
    markFace(context, qCapEntity(made, CapType.END, EntityType.FACE), -1);
    markFace(context, qCapEntity(made, CapType.START, EntityType.FACE), -2);
    const sides = qNonCapEntity(made, EntityType.FACE);
    const y = cross(base.normal, base.x);
    for (var e in loop)
    {
        const m = middle(e);
        markFace(context, qContainsPoint(sides, base.origin + (m[0] * base.x + m[1] * y + height / 2 * base.normal) * millimeter), e.i);
    }
}

function markFace(context is Context, face is Query, side is number)
{
    try silent(setAttribute(context, { "entities" : face, "name" : "junctionFace", "attribute" : side }));
}

function markBody(context is Context, body is Query, name is string, attribute is map)
{
    setAttribute(context, { "entities" : body, "name" : "junction", "attribute" : attribute });
    setProperty(context, { "entities" : body, "propertyType" : PropertyType.NAME, "value" : name });
}

function paint(context is Context, bodies is Query, shade is Color)
{
    if (!isQueryEmpty(context, bodies))
        setProperty(context, { "entities" : bodies, "propertyType" : PropertyType.APPEARANCE, "value" : shade });
}

function connector(context is Context, id is Id, board is Query, at is Vector)
{
    try silent(opMateConnector(context, id, {
                    "coordSystem" : coordSystem(at * millimeter, vector(1, 0, 0), vector(0, 0, 1)),
                    "owner" : board }));
}

// ------------------------------------------------------------------------------------------------ loops

/**
 * A loop of the data as a list of edges with the points in millimetres: { i : number in the data, n : name in the
 * sketch, a, b : ends, m : a point between them (arcs) } or { i, n, c : centre, r } for a circle. Undefined when the
 * data is no loop. Steps of no length are left out, the edges around them meet.
 */
function readLoop(item is map)
{
    if (item.circle is array)
    {
        if (size(item.circle) != 3 || !isNumbers(item.circle) || item.circle[2] < TINY)
            return undefined;
        return [{ "i" : 0, "n" : "round", "c" : [item.circle[0], item.circle[1]], "r" : item.circle[2] }];
    }
    const steps = listOf(item.edge);
    const count = size(steps);
    if (count < 2)
        return undefined;
    for (var step in steps)
    {
        if (!(step is array) || (size(step) != 2 && size(step) != 4) || !isNumbers(step))
            return undefined;
    }
    const start = [steps[count - 1][0], steps[count - 1][1]];
    var from = start;
    var loop = [];
    for (var i = 0; i < count; i += 1)
    {
        const to = [steps[i][0], steps[i][1]];
        const dx = to[0] - from[0];
        const dy = to[1] - from[1];
        const length = sqrt(dx * dx + dy * dy);
        if (length < TINY)
            continue;
        var e = { "i" : i, "a" : from, "b" : to };
        if (size(steps[i]) == 4 && abs(dx * (steps[i][3] - from[1]) - dy * (steps[i][2] - from[0])) / length > TINY)
            e.m = [steps[i][2], steps[i][3]];
        loop = append(loop, e);
        from = to;
    }
    if (size(loop) < 2)
        return undefined;
    loop[size(loop) - 1].b = start;
    return nameEdges(loop);
}

/**
 * Names for the edges that stay the same when other edges come and go, because what an enclosure refers to hangs on
 * them: the side an edge looks at, and its place among the edges that look there (the outermost is 0). A corner cut off
 * a board changes no other name, and neither does a board that gets longer.
 */
function nameEdges(loop is array) returns array
{
    var groups = {};
    for (var j = 0; j < size(loop); j += 1)
    {
        const e = loop[j];
        const dx = e.b[0] - e.a[0];
        const dy = e.b[1] - e.a[1];
        const length = sqrt(dx * dx + dy * dy);
        const angle = round(atan2(-dx, dy) / degree);
        const m = e.m == undefined ? e.a : e.m;
        const group = (e.m == undefined ? "side" : "arc") ~ (angle < 0 ? angle + 360 : angle + 0);
        groups[group] = append(groups[group] == undefined ? [] : groups[group], {
                    "j" : j,
                    "out" : round((dy * m[0] - dx * m[1]) / length * 1000),
                    "along" : (dx * e.a[0] + dy * e.a[1]) / length });
    }
    var named = loop;
    for (var group, members in groups)
    {
        const sorted = size(members) == 1 ? members : sort(members, function(p, q) { return p.out != q.out ? q.out - p.out : p.along - q.along; });
        for (var k = 0; k < size(sorted); k += 1)
            named[sorted[k].j].n = group ~ "_" ~ k;
    }
    return named;
}

function drawLoop(sketch is Sketch, prefix is string, loop is array)
{
    for (var e in loop)
    {
        if (e.c != undefined)
            skCircle(sketch, prefix ~ e.n, { "center" : vector(e.c) * millimeter, "radius" : e.r * millimeter });
        else if (e.m != undefined)
            skArc(sketch, prefix ~ e.n, { "start" : vector(e.a) * millimeter, "mid" : vector(e.m) * millimeter, "end" : vector(e.b) * millimeter });
        else
            skLineSegment(sketch, prefix ~ e.n, { "start" : vector(e.a) * millimeter, "end" : vector(e.b) * millimeter });
    }
}

/** A point in the middle of an edge (somewhere on it, for an arc). */
function middle(e is map) returns array
{
    if (e.c != undefined)
        return [e.c[0] + e.r, e.c[1]];
    return e.m != undefined ? e.m : [(e.a[0] + e.b[0]) / 2, (e.a[1] + e.b[1]) / 2];
}

// ------------------------------------------------------------------------------------------------ the data

function listOf(value) returns array
{
    return value is array ? value : [];
}

function textOf(value) returns string
{
    return value is string ? value : "";
}

function isNumbers(values is array) returns boolean
{
    for (var v in values)
    {
        if (!(v is number))
            return false;
    }
    return true;
}

function label(item, other is string) returns string
{
    return item is map && item.name is string && item.name != "" ? item.name : other;
}

function formatVersion(format is string)
{
    const found = match(format, FORMAT ~ "([0-9]+)");
    return found.hasMatch ? stringToNumber(found.captures[1]) : 0;
}

/** A key of the data as a part of an operation id, one that no other key got. */
function freshId(used is box, key is string) returns string
{
    var out = replace(replace(key, "#", "-"), "[^a-zA-Z0-9_-]", "_");
    if (out == "")
        out = "item";
    var n = 2;
    var name = out;
    while (used[][name] != undefined)
    {
        name = out ~ "_" ~ n;
        n += 1;
    }
    used[][name] = true;
    return name;
}

function idText(id is Id) returns string
{
    return id[0];
}

function tell(problems is box, key is string, text is string)
{
    problems[] = append(problems[], { "k" : key, "t" : text });
}

/**
 * One message on the feature: what could not be built (a warning), then what Junction has to say. Onshape shows 200
 * characters at most, and plain ones only.
 */
function report(context is Context, id is Id, problems is array, notes is array)
{
    const lines = concatenateArrays([mapArray(problems, function(p) { return p.t; }), filter(notes, function(n) { return n is string && n != ""; })]);
    if (size(lines) == 0)
        return;
    const LONGEST = 184;
    var text = "";
    for (var i = 0; i < size(lines); i += 1)
    {
        const next = replace(lines[i], "[^ -~]+", "?");
        if (i > 0 && length(text) + length(next) > LONGEST)
        {
            text = text ~ " And " ~ (size(lines) - i) ~ " more.";
            break;
        }
        text = text ~ (i == 0 ? "" : " ") ~ (length(next) > LONGEST ? substring(next, 0, LONGEST - 3) ~ "..." : next);
    }
    if (size(problems) > 0)
        reportFeatureWarning(context, id, text);
    else
        reportFeatureInfo(context, id, text);
}

// ------------------------------------------------------------------------------------------------ Junction keep-out

/**
 * A keep-out drawn in Onshape: the area of a sketch or of a flat face, on one side of the board or on both, from the
 * board's surface up. Junction reads it back and offers it for review.
 */
annotation { "Feature Type Name" : "Junction keep-out",
             "Feature Name Template" : "Keep-out: #name",
             "Manipulator Change Function" : "keepoutManipulators",
             "Editing Logic Function" : "keepoutLogic",
             "Feature Type Description" : "An area of the board that has to stay free. Junction shows it to the person who lays out the board." }
export const junctionKeepout = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Area", "Filter" : EntityType.FACE && GeometryType.PLANE && ConstructionObject.NO, "MaxNumberOfPicks" : 1,
                     "Description" : "A region of a sketch or a flat face, parallel to the board. It is carried over to the board's surface." }
        definition.area is Query;

        annotation { "Name" : "Keep out", "Default" : KeepoutKind.COMPONENT,
                     "Description" : "What must not be placed in the area." }
        definition.kind is KeepoutKind;

        annotation { "Name" : "Side", "Default" : KeepoutSide.TOP, "UIHint" : UIHint.HORIZONTAL_ENUM,
                     "Description" : "The side of the board that has to stay free." }
        definition.side is KeepoutSide;

        annotation { "Name" : "Height", "Description" : "How far the free space reaches, measured from the board." }
        isLength(definition.height, KEEPOUT_HEIGHT_BOUNDS);

        annotation { "Name" : "Name", "Default" : "Keep-out", "MaxLength" : 60,
                     "Description" : "Junction shows this name beside the area." }
        definition.name is string;
    }
    {
        verifyNonemptyQuery(context, definition, "area", "Pick a region of a sketch or a flat face.");
        const flat = evPlane(context, { "face" : definition.area });
        if (abs(flat.normal[2]) < 1 - 1e-9)
            throw regenError("Pick an area that is parallel to the board.", ["area"], definition.area);

        const t = boardThickness(context);
        const up = definition.side != KeepoutSide.BOTTOM;
        const down = definition.side != KeepoutSide.TOP;
        const z0 = down ? -definition.height : t;
        const z1 = up ? t + definition.height : 0 * meter;
        opExtrude(context, id + "extrude", {
                    "entities" : definition.area,
                    "direction" : vector(0, 0, 1),
                    "endBound" : BoundingType.BLIND,
                    "endDepth" : z1 - z0 });
        const shift = z0 - flat.origin[2];
        if (abs(shift) > TOLERANCE.zeroLength * meter)
            opTransform(context, id + "place", { "bodies" : qCreatedBy(id + "extrude", EntityType.BODY), "transform" : transform(vector(0 * meter, 0 * meter, shift)) });

        const body = qBodyType(qCreatedBy(id + "extrude", EntityType.BODY), BodyType.SOLID);
        const name = definition.name == "" ? "Keep-out" : definition.name;
        markBody(context, body, "Keep-out: " ~ name, { "k" : "", "t" : "keepout", "id" : idText(id), "n" : name, "kind" : KIND_KEY[definition.kind] });
        paint(context, body, KEEPOUT_COLOR);

        const centre = box3dCenter(evBox3d(context, { "topology" : body, "tight" : false }));
        addManipulators(context, id, { "height" : linearManipulator({
                            "base" : vector(centre[0], centre[1], up ? t : 0 * meter),
                            "direction" : vector(0, 0, up ? 1 : -1),
                            "offset" : definition.height,
                            "minValue" : 0.1 * millimeter,
                            "primaryParameterId" : "height" }) });
    }, { "kind" : KeepoutKind.COMPONENT, "side" : KeepoutSide.TOP, "height" : 10 * millimeter, "name" : "Keep-out" });

export function keepoutManipulators(context is Context, definition is map, newManipulators is map) returns map
{
    if (newManipulators["height"] is Manipulator)
        definition.height = max(newManipulators["height"].offset, 0.1 * millimeter);
    return definition;
}

/** A face that looks down is on the bottom: the side follows the pick until the person sets it. */
export function keepoutLogic(context is Context, id is Id, oldDefinition is map, definition is map, isCreating is boolean, specifiedParameters is map, hiddenBodies is Query) returns map
{
    if (isCreating && !specifiedParameters.side && definition.area != oldDefinition.area && !isQueryEmpty(context, definition.area))
    {
        const flat = try silent(evPlane(context, { "face" : definition.area }));
        if (flat != undefined)
            definition.side = flat.normal[2] < 0 && flat.origin[2] < TOLERANCE.zeroLength * meter ? KeepoutSide.BOTTOM : KeepoutSide.TOP;
    }
    return definition;
}

/** How thick the board is as Junction sent it (1.6 mm when there is none here). */
function boardThickness(context is Context) returns ValueWithUnits
{
    for (var body in evaluateQuery(context, qHasAttributeWithValueMatching("junction", { "t" : "pcb" })))
    {
        const mark = getAttribute(context, { "entity" : body, "name" : "junction" });
        if (mark.d is map && mark.d.t is number)
            return mark.d.t * millimeter;
    }
    return 1.6 * millimeter;
}

// ------------------------------------------------------------------------------------------------ Junction move part

/**
 * Moves a part in the plane of the board, turns it and puts it on the other side. The part stays on the board: flipping
 * is half a turn about the part's own X axis, which is how a board editor flips it. Junction reads the new place back.
 */
annotation { "Feature Type Name" : "Junction move part",
             "Feature Name Template" : "Move #partName",
             "Manipulator Change Function" : "movePartManipulators",
             "Feature Type Description" : "Moves a part of the board and keeps it on the board. Junction offers the new place to the person who lays out the board." }
export const junctionMovePart = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Part", "Filter" : EntityType.BODY && BodyType.SOLID, "MaxNumberOfPicks" : 1,
                     "Description" : "A part that stands on the Junction board." }
        definition.part is Query;

        annotation { "Name" : "Move in X", "Description" : "To the right on the board's top side. The arrow in the view does the same." }
        isLength(definition.dx, ZERO_DEFAULT_LENGTH_BOUNDS);

        annotation { "Name" : "Move in Y", "Description" : "Up on the board's top side. The arrow in the view does the same." }
        isLength(definition.dy, ZERO_DEFAULT_LENGTH_BOUNDS);

        annotation { "Name" : "Turn", "Description" : "Counter-clockwise, seen from the board's top side." }
        isAngle(definition.turn, TURN_BOUNDS);

        annotation { "Name" : "Put on the other side", "Default" : false,
                     "Description" : "Flips the part through the board, about its own X axis." }
        definition.flip is boolean;
    }
    {
        verifyNonemptyQuery(context, definition, "part", "Pick a part of the Junction board.");
        const mark = getAttribute(context, { "entity" : definition.part, "name" : "junction" });
        if (!(mark is map) || mark.t != "part")
            throw regenError("Pick a part of the Junction board. Other bodies are moved with Transform.", ["part"], definition.part);
        setFeatureComputedParameter(context, id, { "name" : "partName", "value" : label(mark.d, "part") });

        const t = mark.z * millimeter;
        const place = placeOfPart(context, definition.part, mark);
        const z = Z_DIRECTION;
        var move = transform(vector(definition.dx, definition.dy, 0 * meter)) * rotationAround(line(place.origin, z), definition.turn);
        if (definition.flip)
            move = move * rotationAround(line(vector(place.origin[0], place.origin[1], t / 2), place.xAxis), 180 * degree);
        opTransform(context, id + "transform", { "bodies" : definition.part, "transform" : move });

        const from = vector(place.origin[0], place.origin[1], place.top != definition.flip ? t : 0 * meter);
        const to = from + vector(definition.dx, definition.dy, 0 * meter);
        const reach = max(2 * millimeter, box3dDiagonalLength(evBox3d(context, { "topology" : definition.part, "tight" : false })) / 2);
        addManipulators(context, id, {
                    "dx" : linearManipulator({ "base" : from + vector(0 * meter, definition.dy, 0 * meter), "direction" : X_DIRECTION, "offset" : definition.dx, "primaryParameterId" : "dx" }),
                    "dy" : linearManipulator({ "base" : from + vector(definition.dx, 0 * meter, 0 * meter), "direction" : Y_DIRECTION, "offset" : definition.dy, "primaryParameterId" : "dy" }),
                    "turn" : angularManipulator({ "axisOrigin" : to, "axisDirection" : z, "rotationOrigin" : to + place.xAxis * reach, "angle" : definition.turn, "primaryParameterId" : "turn" }),
                    "flip" : flipManipulator({ "base" : to, "direction" : place.top ? z : -z, "flipped" : definition.flip }) });
    }, { "dx" : 0 * meter, "dy" : 0 * meter, "turn" : 0 * degree, "flip" : false });

export function movePartManipulators(context is Context, definition is map, newManipulators is map) returns map
{
    if (newManipulators["dx"] is Manipulator)
        definition.dx = newManipulators["dx"].offset;
    if (newManipulators["dy"] is Manipulator)
        definition.dy = newManipulators["dy"].offset;
    if (newManipulators["turn"] is Manipulator)
        definition.turn = newManipulators["turn"].angle;
    if (newManipulators["flip"] is Manipulator)
        definition.flip = newManipulators["flip"].flipped;
    return definition;
}

/**
 * Where a part stands now, read from its faces (a Transform before this feature may have moved it):
 * { origin : its own origin on the board, xAxis, top : on the top side }. As Junction placed it when the faces are gone.
 */
function placeOfPart(context is Context, part is Query, mark is map) returns map
{
    const d = mark.d;
    const loop = readLoop(d);
    var up = d.side != "bottom";
    var sides = [];
    for (var face in evaluateQuery(context, qGeometry(qOwnedByBody(part, EntityType.FACE), GeometryType.PLANE)))
    {
        const i = getAttribute(context, { "entity" : face, "name" : "junctionFace" });
        if (!(i is number))
            continue;
        const tangent = evFaceTangentPlane(context, { "face" : face, "parameter" : vector(0.5, 0.5) });
        if (i == -1)
            up = tangent.normal[2] > 0;
        else if (i == -2)
            up = tangent.normal[2] < 0;
        else if (size(sides) == 0 || (size(sides) == 1 && abs(dot(sides[0].plane.normal, tangent.normal)) < 0.98))
            sides = append(sides, { "i" : i, "plane" : tangent });
    }
    var corners = [];
    for (var side in sides)
    {
        for (var e in loop)
        {
            if (e.i == side.i)
                corners = append(corners, { "e" : e, "normal" : side.plane.normal, "origin" : side.plane.origin });
        }
    }
    if (size(corners) < 2)
        return { "origin" : vector(d.x, d.y, 0) * millimeter, "xAxis" : vector(cos(d.rot * degree), sin(d.rot * degree), 0), "top" : up };

    // an edge's outward normal (u, v) in the part's own frame against the face's normal in the studio: that is the turn
    const z = vector(0, 0, up ? 1 : -1);
    var turned = [];
    for (var corner in corners)
    {
        const e = corner.e;
        const l = sqrt((e.b[0] - e.a[0]) ^ 2 + (e.b[1] - e.a[1]) ^ 2);
        const u = (e.b[1] - e.a[1]) / l;
        const v = -(e.b[0] - e.a[0]) / l;
        turned = append(turned, { "normal" : corner.normal, "x" : u * corner.normal - v * cross(z, corner.normal),
                    // how far the origin is behind this face
                    "at" : dot(corner.normal, corner.origin) - (u * e.a[0] + v * e.a[1]) * millimeter });
    }
    const n = turned[0].normal;
    const m = turned[1].normal;
    const det = n[0] * m[1] - n[1] * m[0];
    return { "origin" : vector((turned[0].at * m[1] - turned[1].at * n[1]) / det, (n[0] * turned[1].at - m[0] * turned[0].at) / det, 0 * meter),
            "xAxis" : normalize(turned[0].x), "top" : up };
}
