"""The strict part of the stand-in: every class of `adsk` here is checked against ../../adsk_reference.py.

What the reference does not list does not exist, "get" properties cannot be set, arguments and results have to be of
the types it gives, nothing may be used from another thread, nothing may be used after it was deleted, and the design
may only be changed while a command runs (or while the test plays the person: RIG.person("...")).  Every breach raises
and is kept in RIG.faults, so that a try/except in the add-in cannot hide it."""

import contextlib
import copy
import os
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
import adsk_reference  # noqa: E402

REF = adsk_reference.load()
CLASSES = {}
MISSING = object()


class Step(object):
    """One undo step: how to take back each change, newest last."""

    def __init__(self, name):
        self.name, self.back, self.redo = name, [], []


class Rig(object):
    """The state of the stand-in, and the hands of the person at the computer (see person.py for those)."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.main = threading.get_ident()
        self.faults, self.boxes, self.answers, self.pumped = [], [], [], 0
        self.hidden = set()       # members an older Fusion does not have, "fusion.Design.designIntent"
        self.step = None          # the open undo step
        self.in_command_event = 0
        self.internal = 0         # the stand-in itself is at work: no checks
        self.lock = threading.Lock()
        self.queue = []           # custom events that wait for the main thread
        self.log = []

    def fault(self, text):
        self.faults.append(text)

    @contextlib.contextmanager
    def person(self, name):
        """What the person does by hand: one undo step of the document in front."""
        doc = CLASSES["core.Application"]._it._doc_now
        before, self.step = self.step, Step(name)
        try:
            yield
        finally:
            if doc is not None and self.step.back:
                doc._undo.append(self.step)
            self.step = before

    def change(self, what, back):
        """A change of a design: `back` takes it back."""
        if self.internal:
            return
        if self.step is None:
            self.fault("the design was changed outside a command: %s" % what)
            raise RuntimeError("changed outside a command: %s" % what)
        self.step.back.append(back)


RIG = Rig()


class Enum(int):
    """An enum value that knows its enum, so that a value of another one is caught."""

    def __new__(cls, value, of, name):
        e = int.__new__(cls, value)
        e.of, e.word = of, name
        return e

    def __repr__(self):
        return "%s.%s" % (self.of, self.word)

    def __deepcopy__(self, memo):
        return self


def enum(full):
    short = full.split(".")[1]
    return type(short, (object,), {k: Enum(v, short, k) for k, v in adsk_reference.ENUMS[full].items()})


def find(name):
    return CLASSES.get("core." + name) or CLASSES.get("fusion." + name)


def fits(v, t):
    for one in t.split("|"):
        if one in ("any", "Base"):
            return True
        if one == "bool" and type(v) is bool:
            return True
        if one == "str" and type(v) is str:
            return True
        if one == "int" and type(v) is int:
            return True
        if one == "float" and type(v) in (int, float) and v == v and abs(v) != float("inf"):
            return True
        if one == "tuple" and type(v) is tuple:
            return True
        if isinstance(v, Enum) and v.of == one:
            return True
        c = find(one)
        if c is not None and isinstance(v, c):
            return True
        if one == "EventHandler" and isinstance(v, Handler):
            return True
    return False


class Vector(object):
    """The kind of array Fusion's calls give back: it can be read like a list, but it is not one."""

    def __init__(self, items):
        self._items = list(items)

    def __len__(self):
        return len(self._items)

    def __getitem__(self, i):
        return self._items[i]

    def __iter__(self):
        return iter(list(self._items))


class Handler(object):
    """The base of all event handlers: Fusion calls notify."""

    def __init__(self):
        self._made = True

    def notify(self, args):
        raise NotImplementedError


def fresh(v):
    """Each call gives a new Python object for the same thing, as in Fusion: `is` and own attributes do not last."""
    if isinstance(v, Obj):
        return v._handle()
    if isinstance(v, tuple):
        return tuple(fresh(x) for x in v)
    if isinstance(v, (list, Vector)):
        return Vector([fresh(x) for x in v])
    return v


def guard(obj, name, spec):
    full = "%s.%s" % (type(obj)._name if isinstance(obj, Obj) else obj, name)
    if RIG.internal:
        return full
    if threading.get_ident() != RIG.main and name != "fireCustomEvent":
        RIG.fault("%s was used from another thread" % full)
        raise RuntimeError("%s: not in the main thread" % full)
    if full in RIG.hidden:
        raise AttributeError("%s: this version of Fusion does not have it" % full)
    if isinstance(obj, Obj) and name not in ("isValid", "objectType") and not obj._valid():
        RIG.fault("%s was used after it was gone" % full)
        raise RuntimeError("2 : InternalValidationError : %s" % full)
    return full


def method(name, spec, fn, static=False):
    def call(self, *args):
        full = guard(self, name, spec)
        want = spec["args"]
        if len(args) > len(want) or any(not a["optional"] for a in want[len(args):]):
            RIG.fault("%s takes (%s), got %d arguments" % (full, ", ".join(a["name"] for a in want), len(args)))
            raise TypeError("%s: wrong number of arguments" % full)
        for a, v in zip(want, args):
            if not fits(v, a["type"]):
                RIG.fault("%s: %s has to be %s, got %r" % (full, a["name"], a["type"], v))
                raise TypeError("in method '%s', argument '%s' of type '%s'" % (full, a["name"], a["type"]))
            if isinstance(v, Obj) and not v._valid():
                RIG.fault("%s: %s is gone" % (full, a["name"]))
                raise RuntimeError("%s: invalid argument %s" % (full, a["name"]))
        out = fn(self, *args) if not static else fn(*args)
        if out is None and not spec["none"] and not RIG.internal:
            raise AssertionError("the stand-in gave None for %s" % full)
        if out is not None and not fits(out, spec["type"]) and spec["type"] not in ("Base",):
            raise AssertionError("the stand-in gave %r for %s" % (out, full))
        return fresh(out)
    call.__name__ = name
    if static:
        return staticmethod(lambda *args: call(None if False else CLASS_OF[name, spec["page"]], *args))
    return call


CLASS_OF = {}


def prop(name, spec, own):
    def get(self):
        guard(self, name, spec)
        if own is not None:
            v = own.fget(self)
        else:
            v = self.__dict__.get("_" + name, MISSING)
            if v is MISSING:
                raise NotImplementedError("the stand-in does not fill in %s.%s" % (type(self)._name, name))
        return fresh(v)

    def put(self, v):
        full = guard(self, name, spec)
        if spec["kind"] != "set":
            RIG.fault("%s can only be read" % full)
            raise AttributeError("%s can only be read" % full)
        if not (fits(v, spec["type"]) or (v is None and spec["none"])):
            RIG.fault("%s has to be %s, got %r" % (full, spec["type"], v))
            raise TypeError("%s has to be %s" % (full, spec["type"]))
        if own is not None and own.fset is not None:
            own.fset(self, v)
        else:
            self._put("_" + name, v)
    return property(get, put)


class Obj(object):
    """The base of all objects of the stand-in."""

    _name = "core.Base"
    _doc = None
    _gone = False

    def __init_subclass__(cls, **kw):
        super().__init_subclass__(**kw)
        name = "%s.%s" % (cls.__module__.split(".")[-1], cls.__name__)
        if name not in REF:
            raise TypeError("%s is not in the reference" % name)
        cls._name = name
        CLASSES[name] = cls
        members = REF[name]["members"]
        for k in [k for k in vars(cls) if not k.startswith("_") and k not in members]:
            raise TypeError("%s.%s is not in the reference" % (name, k))
        for k, spec in members.items():
            mine = vars(cls).get(k)
            if mine is None and any(k in vars(b) for b in cls.__mro__[1:-1] if b is not Obj):
                continue
            if k in ("objectType", "classType", "cast", "isValid"):
                continue
            if spec["kind"] in ("get", "set", "event"):
                setattr(cls, k, prop(k, spec, mine))
            elif mine is None:
                def lacking(self, *a, _k=k):
                    raise NotImplementedError("the stand-in does not have %s.%s" % (name, _k))
                setattr(cls, k, lacking)
            elif isinstance(mine, staticmethod):
                CLASS_OF[k, spec["page"]] = name
                setattr(cls, k, method(k, spec, mine.__func__, static=True))
            else:
                setattr(cls, k, method(k, spec, mine))

    def __init__(self, doc=None, **kw):
        d = self.__dict__
        d["_doc"] = doc
        for k, v in kw.items():
            d["_" + k] = v

    # -- the stand-in's own
    def _handle(self):
        h = object.__new__(type(self))
        object.__setattr__(h, "__dict__", self.__dict__)
        return h

    def _valid(self):
        d = self.__dict__.get("_doc")
        return not self.__dict__.get("_gone") and (d is None or d.__dict__.get("_open", True))

    def _put(self, key, v):
        """Change a value; it can be taken back when the object belongs to a design."""
        d = self.__dict__
        was = d.get(key, MISSING)

        def back():
            if was is MISSING:
                d.pop(key, None)
            else:
                d[key] = was
        if d.get("_doc") is not None:
            RIG.change("%s%s" % (type(self)._name, key), back)
        d[key] = v

    def _insert(self, items, i, v, what):
        items.insert(i, v)
        RIG.change(what, lambda: items.remove(v))

    def _take(self, items, v, what):
        i = next(k for k, x in enumerate(items) if x == v)
        x = items.pop(i)
        RIG.change(what, lambda: items.insert(i, x))

    def __eq__(self, other):
        return isinstance(other, Obj) and other.__dict__ is self.__dict__

    def __ne__(self, other):
        return not self == other

    __hash__ = None

    def __setattr__(self, name, v):
        if name.startswith("_"):
            self.__dict__[name] = v
        elif isinstance(getattr(type(self), name, None), property):
            getattr(type(self), name).__set__(self, v)
        else:
            RIG.fault("%s.%s is not in the reference (set)" % (type(self)._name, name))
            raise AttributeError("%s has no %s" % (type(self)._name, name))

    def __deepcopy__(self, memo):
        """A copy whose handles share their state, as the originals do."""
        d, h = self.__dict__, object.__new__(type(self))
        if id(d) not in memo:
            memo[id(d)] = new = {}
            new.update((k, copy.deepcopy(v, memo)) for k, v in d.items())
        object.__setattr__(h, "__dict__", memo[id(d)])
        return h

    def __getattr__(self, name):
        if not name.startswith("_") and "%s.%s" % (type(self)._name, name) not in RIG.hidden:
            RIG.fault("%s.%s is not in the reference" % (type(self)._name, name))
        raise AttributeError("%s has no %s" % (type(self)._name, name))

    # -- what every object has
    @property
    def isValid(self):
        guard(self, "isValid", None)
        return self._valid()

    @classmethod
    def classType(cls):
        return "adsk::%s::%s" % tuple(cls._name.split("."))

    @property
    def objectType(self):
        guard(self, "objectType", None)
        return type(self).classType()

    @classmethod
    def cast(cls, arg):
        return arg if isinstance(arg, cls) else None


REF["_strict.Collection"] = {"page": "", "base": None, "members": {}}


class Collection(Obj):
    """Not an API class: what the collections share (count, item, len(), [], for)."""

    def __init_subclass__(cls, **kw):
        super().__init_subclass__(**kw)

    def _all(self):
        return self._items

    def __len__(self):
        guard(self, "count", None)
        return len(self._all())

    def __iter__(self):
        guard(self, "item", None)
        return iter([fresh(x) for x in self._all()])

    def __getitem__(self, i):
        guard(self, "item", None)
        v = self._all()[i]
        return [fresh(x) for x in v] if isinstance(i, slice) else fresh(v)


def counted(cls):
    """count and item for a collection class."""
    members = REF[cls._name]["members"]
    cls.count = prop("count", members["count"], property(lambda self: len(self._all())))
    cls.item = method("item", members["item"], lambda self, i: self._all()[i] if 0 <= i < len(self._all()) else None)
    return cls


@contextlib.contextmanager
def inside():
    """The stand-in looks at its own objects: no checks."""
    RIG.internal += 1
    try:
        yield
    finally:
        RIG.internal -= 1
