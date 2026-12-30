"""adsk.fusion of the stand-in: a design with components, sketches, extrudes, a timeline and pending positions.

Real enough for the add-in: a sketch's closed loops of lines, arcs and circles are its profiles; an extrude follows
its profile as long as the profile is made of the same curves, and is broken otherwise; what is behind the timeline's
marker is not there; moved occurrences go back when anything is modelled before a snapshot was taken."""

import math

from ._strict import Collection, Obj, RIG, counted, enum, inside
from .core import Arc3D, Attributes, BoundingBox3D, Circle3D, Document, Line3D, NurbsCurve3D, Point3D, Product

DesignTypes = enum("fusion.DesignTypes")
DesignIntentTypes = enum("fusion.DesignIntentTypes")
CalculationAccuracy = enum("fusion.CalculationAccuracy")
FeatureOperations = enum("fusion.FeatureOperations")
NEAR = 1e-5   # cm


def _in_design(cls):
    """Attributes for a class whose objects belong to a design."""
    cls._with_attributes = True
    return cls


class _Thing(object):
    """Mixed into the classes that carry attributes and a place in the timeline."""

    @property
    def attributes(self):
        if "_attributes" not in self.__dict__:
            self.__dict__["_attributes"] = Attributes(self._doc, items=[])
        return self._attributes

    def _here(self):
        """Not behind the timeline's marker."""
        t = self.__dict__.get("_step_")
        return t is None or t._place() < self._doc._design._timeline._marker

    def _timeline_object(self):
        if self._doc._design._designType != DesignTypes.ParametricDesignType:
            return None
        return self.__dict__.get("_step_")


# ---------------------------------------------------------------- the timeline and snapshots

class TimelineObject(Obj):
    def _place(self):
        steps, i = self._doc._design._timeline._steps, self.__dict__.get("_at_", 0)
        if i >= len(steps) or steps[i].__dict__ is not self.__dict__:       # the list has changed since: count again
            for i, t in enumerate(steps):
                t.__dict__["_at_"] = i
            i = self.__dict__["_at_"]
        return i

    index = property(lambda self: self._place())

    def rollTo(self, rollBefore):
        return self._doc._design._timeline._go(self._place() + (0 if rollBefore else 1))


class Timeline(Obj):
    count = property(lambda self: len(self._steps))

    @property
    def markerPosition(self):
        return self._marker

    @markerPosition.setter
    def markerPosition(self, v):
        self._go(v)

    def moveToEnd(self):
        return self._go(len(self._steps))

    def _go(self, to):
        if not 0 <= to <= len(self._steps):
            return False
        if to != self._marker:
            self._doc._design._lose_moves("the timeline was rolled")
            self._put("_marker", to)
            self._doc._design._compute()
        return True

    def _new(self, entity, what):
        t = TimelineObject(self._doc, entity=entity)
        self._insert(self._steps, self._marker, t, what)
        self._put("_marker", self._marker + 1)
        return t


class Snapshot(Obj):
    pass


class Snapshots(Obj):
    @property
    def hasPendingSnapshot(self):
        return bool(self._doc._design._moved())

    def add(self):
        d = self._doc._design
        if not d._moved():
            RIG.fault("Snapshots.add while nothing has moved")
            raise RuntimeError("3 : no pending snapshot")
        for o in d._moved():
            o._put("_kept", o._matrix)
        s = Snapshot(self._doc)
        d._timeline._new(s, "Snapshots.add")
        d._shots += 1
        return s


# ---------------------------------------------------------------- sketches

class SketchPoint(Obj):
    geometry = property(lambda self: Point3D(None, x=self._at[0], y=self._at[1], z=0.0))

    def move(self, translation):
        sk = self._sketch
        if any(self == p for p in sk._held):
            return False   # a constraint of the person holds it
        self._put("_at", (self._at[0] + translation._x, self._at[1] + translation._y))
        for c in sk._curves:
            if isinstance(c, SketchArc) and (c._a == self or c._b == self):
                c._follow()
        sk._changed()
        return True


class SketchCurve(_Thing, Obj):
    def deleteMe(self):
        sk = self._sketch
        self._take(sk._curves, self, "a sketch curve")
        self._put("_gone", True)
        for p in self._points():
            if not any(p == q for c in sk._curves for q in c._points()):
                p._put("_gone", True)
        sk._changed()
        return True

    def _points(self):
        return [self._a, self._b]

    def _path(self):
        """The curve as points, for areas and what lies in what."""
        g = self.geometry
        n = 1 if isinstance(self, SketchLine) else 180
        with inside():
            at = g.evaluator._at
        return [at(i / n) for i in range(n + 1)]


class SketchLine(SketchCurve):
    startSketchPoint = property(lambda self: self._a)
    endSketchPoint = property(lambda self: self._b)
    geometry = property(lambda self: Line3D(None, a=self._a._at, b=self._b._at))


class SketchArc(SketchCurve):
    """From _a to _b, counter-clockwise round _c."""

    startSketchPoint = property(lambda self: self._a)
    endSketchPoint = property(lambda self: self._b)
    centerSketchPoint = property(lambda self: self._c)

    def _points(self):
        return [self._a, self._b, self._c]

    def _angles(self):
        c = self._c._at
        f = math.atan2(self._a._at[1] - c[1], self._a._at[0] - c[0])
        return f, (math.atan2(self._b._at[1] - c[1], self._b._at[0] - c[0]) - f) % (2 * math.pi)

    @property
    def geometry(self):
        f, s = self._angles()
        return Arc3D(None, c=self._c._at, r=math.dist(self._a._at, self._c._at), **{"from": f, "sweep": s})

    def _follow(self):
        """An end was moved: the solver keeps the radius and the side the centre is on, when it can."""
        a, b = self._a._at, self._b._at
        d = math.dist(a, b)
        r = max(self._r, d / 2)
        if d < 1e-9:
            return
        h = math.sqrt(max(0.0, r * r - d * d / 4))
        m, n = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2), ((b[1] - a[1]) / d, (a[0] - b[0]) / d)
        side = -1 if self._minor else 1
        self._c._put("_at", (m[0] + side * h * n[0], m[1] + side * h * n[1]))


class SketchCircle(SketchCurve):
    centerSketchPoint = property(lambda self: self._c)
    geometry = property(lambda self: Circle3D(None, c=self._c._at, r=self._r))

    @property
    def radius(self):
        return self._r

    @radius.setter
    def radius(self, v):
        if v <= 0:
            raise RuntimeError("3 : radius")
        self._put("_r", v)
        self._sketch._changed()

    def _points(self):
        return [self._c]


class SketchFittedSpline(SketchCurve):
    """For what a person draws: a smooth wave between two points."""

    @property
    def geometry(self):
        a, b, h = self._a._at, self._b._at, self._high

        def at(t):
            s = h * math.sin(math.pi * t)
            d = math.dist(a, b)
            return (a[0] + (b[0] - a[0]) * t - s * (b[1] - a[1]) / d, a[1] + (b[1] - a[1]) * t + s * (b[0] - a[0]) / d)
        return NurbsCurve3D(None, at=at)


class _Kind(object):
    """sketchLines, sketchArcs, sketchCircles: their add methods."""

    def _point(self, p):
        if isinstance(p, SketchPoint):
            if p._sketch != self._sketch:
                RIG.fault("a sketch point of another sketch")
            return p
        if abs(p._z) > 1e-9:
            RIG.fault("a point outside the sketch's plane")
        return SketchPoint(self._doc, at=(p._x, p._y), sketch=self._sketch)

    def _add(self, c):
        sk = self._sketch
        if not sk._here():
            raise RuntimeError("the sketch is rolled back")
        self._insert(sk._curves, len(sk._curves), c, "a new sketch curve")
        sk._changed()
        return c


class SketchLines(_Kind, Obj):
    def addByTwoPoints(self, startPoint, endPoint):
        a, b = self._point(startPoint), self._point(endPoint)
        if math.dist(a._at, b._at) < 1e-6:
            return None
        return self._add(SketchLine(self._doc, a=a, b=b, sketch=self._sketch, isConstruction=False, isReference=False))


class SketchArcs(_Kind, Obj):
    def addByThreePoints(self, startPoint, point, endPoint):
        a, b, m = self._point(startPoint), self._point(endPoint), (point._x, point._y)
        (ax, ay), (bx, by), (cx, cy) = a._at, m, b._at
        d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
        if abs(d) < 1e-12:
            return None
        A, B, C = ax * ax + ay * ay, bx * bx + by * by, cx * cx + cy * cy
        c = ((A * (by - cy) + B * (cy - ay) + C * (ay - by)) / d, (A * (cx - bx) + B * (ax - cx) + C * (bx - ax)) / d)
        if (bx - ax) * (cy - ay) - (by - ay) * (cx - ax) < 0:
            a, b = b, a   # drawn clockwise: Fusion's arcs run counter-clockwise
        arc = SketchArc(self._doc, a=a, b=b, c=SketchPoint(self._doc, at=c, sketch=self._sketch), sketch=self._sketch, isConstruction=False, isReference=False)
        arc._r = math.dist(a._at, c)
        arc._minor = arc._angles()[1] <= math.pi
        return self._add(arc)


class SketchCircles(_Kind, Obj):
    def addByCenterRadius(self, centerPoint, radius):
        if radius <= 0:
            return None
        return self._add(SketchCircle(self._doc, c=self._point(centerPoint), r=float(radius), sketch=self._sketch, isConstruction=False, isReference=False))


@counted
class SketchCurves(Collection):
    def _all(self):
        return self._sketch._curves
    sketchLines = property(lambda self: SketchLines(self._doc, sketch=self._sketch))
    sketchArcs = property(lambda self: SketchArcs(self._doc, sketch=self._sketch))
    sketchCircles = property(lambda self: SketchCircles(self._doc, sketch=self._sketch))


def _area(P):
    return sum(p[0] * q[1] - q[0] * p[1] for p, q in zip(P, P[1:] + P[:1])) / 2


def _within(p, P):
    odd = False
    for a, b in zip(P, P[1:] + P[:1]):
        if (a[1] > p[1]) != (b[1] > p[1]) and p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]:
            odd = not odd
    return odd


def _loops(curves):
    """The closed loops of the curves (only simple ones): [(curves, points, area)]."""
    out, left = [], []
    for c in curves:
        if c._isConstruction:
            continue
        if isinstance(c, SketchCircle):
            out.append(([c], c._path()[:-1], math.pi * c._r ** 2))
        else:
            left.append(c)
    while left:
        first = left.pop(0)
        chain, path = [first], first._path()
        while math.dist(path[0], path[-1]) > NEAR:
            nxt = [c for c in left if min(math.dist(path[-1], c._a._at), math.dist(path[-1], c._b._at)) <= NEAR]
            if len(nxt) != 1:
                chain = None
                break
            c = nxt[0]
            left[:] = [x for x in left if x != c]
            p = c._path()
            if math.dist(path[-1], p[0]) > NEAR:
                p.reverse()
            chain.append(c)
            path += p[1:]
        if chain and len(path) > 3:
            path.pop()
            exact = abs(_area([p for c in [None] for p in path]))
            out.append((chain, path, exact))
    return out


class Profile(Obj):
    """_outer, _inner: loops as _loops gives them."""

    def _valid(self):
        return super()._valid() and self._round == self._sketch._round

    def areaProperties(self, accuracy=None):
        return AreaProperties(None, area=self._size())

    def _size(self):
        return self._outer[2] - sum(i[2] for i in self._inner)

    @property
    def profileLoops(self):
        return ProfileLoops(self._doc, items=[ProfileLoop(self._doc, curves=lp[0], isOuter=lp is self._outer) for lp in [self._outer] + self._inner])


class AreaProperties(Obj):
    pass


@counted
class ProfileLoops(Collection):
    pass


class ProfileLoop(Obj):
    @property
    def profileCurves(self):
        return ProfileCurves(self._doc, items=[ProfileCurve(self._doc, sketchEntity=c, geometry=c.geometry) for c in self._curves])


@counted
class ProfileCurves(Collection):
    pass


class ProfileCurve(Obj):
    pass


@counted
class Profiles(Collection):
    pass


class Sketch(_Thing, Obj):
    def __init__(self, doc, comp):
        super().__init__(doc, comp=comp, curves=[], held=[], isComputeDeferred=False, isLightBulbOn=True, round=0, profs=[], word="Sketch%d" % (len(comp._sketches) + 1))

    @property
    def name(self):
        return self._word

    @name.setter
    def name(self, v):
        self._put("_word", v)

    @property
    def isComputeDeferred(self):
        return self.__dict__["_isComputeDeferred"]

    @isComputeDeferred.setter
    def isComputeDeferred(self, v):
        self.__dict__["_isComputeDeferred"] = v
        if not v:
            self._changed()

    @property
    def sketchCurves(self):
        return SketchCurves(self._doc, sketch=self)

    @property
    def profiles(self):
        return Profiles(self._doc, items=self._profs)

    timelineObject = property(lambda self: self._timeline_object())

    def deleteMe(self):
        self._doc._design._lose_moves("a sketch was deleted")
        self._take(self._comp._sketches, self, "Sketch.deleteMe")
        self._put("_gone", True)
        self._doc._design._drop_step(self)
        self._doc._design._compute()
        return True

    def _changed(self):
        d = self._doc._design
        if self._isComputeDeferred:
            if any(e._sketch == self and e._here() for e in self._comp._extrudes):
                RIG.fault("%s was edited with isComputeDeferred while a feature uses it: roll the timeline back first" % self._word)
            return
        self.__dict__["_round"] += 1
        loops = sorted(_loops(self._curves), key=lambda x: -x[2])
        profs = []
        for i, lp in enumerate(loops):
            kids = []
            for k in loops[i + 1:]:
                if _within(k[1][0], lp[1]) and not any(_within(k[1][0], o[1]) for o in kids):
                    kids.append(k)
            profs.append(Profile(self._doc, outer=lp, inner=kids, sketch=self, round=self._round))
        self.__dict__["_profs"] = profs
        d._compute()


@counted
class Sketches(Collection):
    def _all(self):
        return [s for s in self._comp._sketches if s._here()]

    def add(self, planarEntity, occurrenceForCreation=None):
        d = self._doc._design
        d._may_model("Sketches.add", self._comp)
        if planarEntity._comp != self._comp and occurrenceForCreation is None:
            RIG.fault("Sketches.add: a plane of another component")
        d._lose_moves("a sketch was added")
        s = Sketch(self._doc, self._comp)
        self._insert(self._comp._sketches, len(self._comp._sketches), s, "Sketches.add")
        s._step_ = d._timeline._new(s, "Sketches.add") if d._parametric() else None
        return s


# ---------------------------------------------------------------- features and bodies

class ExtentDefinition(Obj):
    pass


class ModelParameter(Obj):
    @property
    def value(self):
        return self._v

    @value.setter
    def value(self, v):
        self._put("_v", float(v))
        self._doc._design._compute()


class DistanceExtentDefinition(ExtentDefinition):
    pass


class BRepBody(_Thing, Obj):
    """_loops: the profile it was made from, _depth."""

    @property
    def name(self):
        return self._word

    @name.setter
    def name(self, v):
        self._put("_word", v)

    def _volume(self):
        return (self._outer[2] - sum(i[2] for i in self._inner)) * abs(self._depth)

    @property
    def boundingBox(self):
        P = self._outer[1]
        return BoundingBox3D(None, min=(min(p[0] for p in P), min(p[1] for p in P), min(0.0, self._depth)), max=(max(p[0] for p in P), max(p[1] for p in P), max(0.0, self._depth)))

    def deleteMe(self):
        self._take(self._comp._bodies, self, "BRepBody.deleteMe")
        self._put("_gone", True)
        return True


@counted
class BRepBodies(Collection):
    pass


class ExtrudeFeature(_Thing, Obj):
    @property
    def name(self):
        return self._word

    @name.setter
    def name(self, v):
        self._put("_word", v)

    timelineObject = property(lambda self: self._timeline_object())

    @property
    def bodies(self):
        return BRepBodies(self._doc, items=[self._body] if self._body is not None and self._body._valid() else [])

    def _before(self, what):
        t = self._timeline_object()
        if t is None or self._doc._design._timeline._marker != t._place():
            RIG.fault("ExtrudeFeature.%s was set while the timeline's marker was not right before the feature" % what)
            raise RuntimeError("3 : roll the timeline back first")

    @property
    def extentOne(self):
        return DistanceExtentDefinition(self._doc, distance=self._dist) if self._timeline_object() is not None else None

    @extentOne.setter
    def extentOne(self, v):
        self._before("extentOne")
        self._put("_dist", v._distance)

    @property
    def profile(self):
        if self._timeline_object() is None:
            return None
        return next((p for p in self._sketch._profs if self._is(p)), None)

    @profile.setter
    def profile(self, p):
        self._before("profile")
        self._put("_sketch", p._sketch)
        self._put("_of", self._curves_of(p))

    @staticmethod
    def _curves_of(p):
        return [list(lp[0]) for lp in [p._outer] + p._inner]

    def _is(self, p):
        """Made of the same curves."""
        a, b = self._of, self._curves_of(p)
        return len(a) == len(b) and all(any(len(x) == len(y) and all(any(c == e for e in y) for c in x) for y in b) for x in a)

    def _rebuild(self):
        p = None if self._sketch._gone else next((q for q in self._sketch._profs if self._is(q)), None)
        self._put("_sick", p is None)
        if p is None or self._body is None or self._body._gone:
            return
        for k, v in (("_outer", p._outer), ("_inner", p._inner), ("_depth", self._dist._v)):
            self._body._put(k, v)

    def deleteMe(self):
        self._doc._design._lose_moves("a feature was deleted")
        self._take(self._comp._extrudes, self, "ExtrudeFeature.deleteMe")
        self._put("_gone", True)
        if self._body is not None and not self._body._gone:
            self._body.deleteMe()
        self._doc._design._drop_step(self)
        return True


@counted
class ExtrudeFeatures(Collection):
    def _all(self):
        return [e for e in self._comp._extrudes if e._here()] if self._doc._design._parametric() else []

    def addSimple(self, profile, distance, operation):
        d = self._doc._design
        d._may_model("ExtrudeFeatures.addSimple", self._comp)
        if operation != FeatureOperations.NewBodyFeatureOperation:
            raise NotImplementedError("the stand-in only makes new bodies")
        if profile._sketch._comp != self._comp:
            RIG.fault("ExtrudeFeatures.addSimple: a profile of another component")
        if abs(distance._real) < 1e-6:
            return None
        d._lose_moves("a feature was added")
        n = len(self._comp._extrudes) + 1
        body = BRepBody(self._doc, word="Body%d" % (len(self._comp._bodies) + 1), outer=profile._outer, inner=profile._inner, depth=distance._real, comp=self._comp, appearance=None)
        e = ExtrudeFeature(self._doc, word="Extrude%d" % n, comp=self._comp, sketch=profile._sketch, of=ExtrudeFeature._curves_of(profile), dist=ModelParameter(self._doc, v=distance._real), body=body, sick=False)
        self._insert(self._comp._bodies, len(self._comp._bodies), body, "a new body")
        self._insert(self._comp._extrudes, len(self._comp._extrudes), e, "ExtrudeFeatures.addSimple")
        e._step_ = body._step_ = d._timeline._new(e, "ExtrudeFeatures.addSimple") if d._parametric() else None
        return e


class Features(Obj):
    extrudeFeatures = property(lambda self: ExtrudeFeatures(self._doc, comp=self._comp))


# ---------------------------------------------------------------- components and occurrences

class ConstructionPlane(Obj):
    pass


class Component(_Thing, Obj):
    def __init__(self, doc, word):
        super().__init__(doc, word=word, sketches=[], extrudes=[], bodies=[], occs=[])

    @property
    def name(self):
        return self._word

    @name.setter
    def name(self, v):
        self._put("_word", v)

    occurrences = property(lambda self: Occurrences(self._doc, comp=self))
    allOccurrences = property(lambda self: OccurrenceList(self._doc, items=self._deep()))
    sketches = property(lambda self: Sketches(self._doc, comp=self))
    features = property(lambda self: Features(self._doc, comp=self))
    bRepBodies = property(lambda self: BRepBodies(self._doc, items=[b for b in self._bodies if b._here()]))
    xYConstructionPlane = property(lambda self: ConstructionPlane(self._doc, comp=self))

    def _deep(self):
        out = []
        for o in self._occs:
            if o._here():
                out += [o] + o._comp._deep()
        return out


class Occurrence(_Thing, Obj):
    """_matrix is where it is, _kept where the timeline has it."""

    name = property(lambda self: "%s:1" % self._comp._word)
    component = property(lambda self: self._comp)
    nativeObject = property(lambda self: None)

    @property
    def transform2(self):
        return self._matrix._copy()

    @transform2.setter
    def transform2(self, m):
        if self._stuck:
            return   # held by a joint: Fusion puts it back
        self._put("_matrix", m._copy())
        if not self._doc._design._parametric():
            self._put("_kept", self._matrix)

    def deleteMe(self):
        d = self._doc._design
        d._lose_moves("an occurrence was deleted")
        self._take(self._of._occs, self, "Occurrence.deleteMe")
        self._put("_gone", True)
        d._drop_step(self)
        return True


@counted
class Occurrences(Collection):
    def _all(self):
        return [o for o in self._comp._occs if o._here()]

    def addNewComponent(self, transform):
        d = self._doc._design
        if d._designIntent != DesignIntentTypes.HybridDesignIntentType:
            RIG.log.append("addNewComponent in a %s" % d._designIntent.word)
            raise RuntimeError("3 : a component cannot be made in this kind of design")
        d._lose_moves("a component was added")
        names = {o._comp._word for o in d._rootComponent._deep()}
        n = 1
        while "Component%d" % n in names:
            n += 1
        c = Component(self._doc, "Component%d" % n)
        o = Occurrence(self._doc, comp=c, of=self._comp, matrix=transform._copy(), isGroundToParent=True, isReferencedComponent=False, stuck=False)
        o._kept = o._matrix
        self._insert(self._comp._occs, len(self._comp._occs), o, "Occurrences.addNewComponent")
        o._step_ = d._timeline._new(o, "Occurrences.addNewComponent") if d._parametric() else None
        return o


@counted
class OccurrenceList(Collection):
    pass


# ---------------------------------------------------------------- the design

class Design(_Thing, Product):
    def __init__(self, doc, intent, kind):
        super().__init__(doc, productType="DesignProductType", designType=kind, designIntent=intent, shots=0)
        self._rootComponent = Component(doc, "(Unsaved)")
        self._timeline = Timeline(doc, steps=[], marker=0)
        self._activeEditObject = self._rootComponent

    snapshots = property(lambda self: Snapshots(self._doc))

    @property
    def timeline(self):
        if not self._parametric():
            RIG.fault("Design.timeline in a direct design")
            raise RuntimeError("3 : this design has no timeline")
        return self.__dict__["_timeline"]

    @property
    def designIntent(self):
        return self.__dict__["_designIntent"]

    @designIntent.setter
    def designIntent(self, v):
        now, T = self._designIntent, DesignIntentTypes
        if v == T.PartDesignIntentType and self._rootComponent._occs:
            raise RuntimeError("3 : it has components")
        if now == T.AssemblyDesignIntentType and v == T.HybridDesignIntentType:
            raise RuntimeError("3 : not said to be possible in the reference")
        self._put("_designIntent", v)

    def _parametric(self):
        return self._designType == DesignTypes.ParametricDesignType

    def _may_model(self, what, comp):
        if self._designIntent == DesignIntentTypes.AssemblyDesignIntentType:
            RIG.log.append("%s in an assembly design" % what)
            raise RuntimeError("3 : modelling is not possible in an assembly design")

    def _moved(self):
        return [o for o in self._rootComponent._deep() if o._matrix is not o._kept] if self._parametric() else []

    def _lose_moves(self, why):
        moved = self._moved()
        if moved:
            RIG.fault("%s while %d moved parts had no snapshot: they went back" % (why, len(moved)))
            for o in moved:
                o._put("_matrix", o._kept)

    def _drop_step(self, entity):
        t = entity.__dict__.get("_step_")
        if t is None:
            return
        line = self.__dict__["_timeline"]
        at = t._place()
        line._take(line._steps, t, "a timeline step")
        if line._marker > at:
            line._put("_marker", line._marker - 1)

    def _every(self):
        return [self._rootComponent] + [o._comp for o in self._rootComponent._deep()]

    def _compute(self):
        if not self._parametric():
            return
        for c in self._every():
            for e in c._extrudes:
                if e._here() and not e._sketch._isComputeDeferred:
                    e._rebuild()

    def _sick(self):
        return [e._word for c in self._every() for e in c._extrudes if e._sick]


def _new_document(app, name="Untitled", intent="Hybrid", kind="Parametric"):
    """The person makes a new design; it comes to the front."""
    doc = Document(None, name=name, open=True, undo=[])
    with inside():
        doc._design = Design(doc, getattr(DesignIntentTypes, intent + "DesignIntentType"), getattr(DesignTypes, kind + "DesignType"))
    doc._front = doc._design
    app._docs.append(doc)
    app._doc_now = doc
    return doc

