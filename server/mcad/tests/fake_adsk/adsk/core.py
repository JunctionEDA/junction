"""adsk.core of the stand-in: the application, commands and their dialogs, events, points and matrices."""

import math
import os
import weakref

from ._strict import CLASSES, Collection, Handler, Obj, RIG, Vector, enum, fresh, guard, inside, REF  # noqa: F401

MessageBoxButtonTypes = enum("core.MessageBoxButtonTypes")
MessageBoxIconTypes = enum("core.MessageBoxIconTypes")
DialogResults = enum("core.DialogResults")
DropDownStyles = enum("core.DropDownStyles")


# ---------------------------------------------------------------- events

class CommandCreatedEventHandler(Handler):
    pass


class CommandEventHandler(Handler):
    pass


class InputChangedEventHandler(Handler):
    pass


class ValidateInputsEventHandler(Handler):
    pass


class CustomEventHandler(Handler):
    pass


class Event(Obj):
    _takes = Handler

    def __init__(self):
        super().__init__(hands=[])

    def add(self, handler):
        if not isinstance(handler, self._takes):
            RIG.fault("%s takes a %s, got %r" % (type(self)._name, self._takes.__name__, handler))
            return False
        if not getattr(handler, "_made", False):
            RIG.fault("%s: the handler's __init__ did not call the base class" % type(handler).__name__)
        self._hands.append(weakref.ref(handler))   # Fusion does not keep Python's handlers alive
        return True

    def remove(self, handler):
        self._hands[:] = [h for h in self._hands if h() is not handler]
        return True

    def _fire(self, args):
        for ref in list(self._hands):
            h = ref()
            if h is None:
                RIG.fault("%s: its handler was collected, nothing in the add-in keeps it" % type(self)._name)
                continue
            inside_command = not isinstance(self, CustomEvent)
            RIG.in_command_event += inside_command
            try:
                h.notify(args)
            except Exception as e:   # Fusion would only write it to its log
                RIG.fault("%s let an error out: %r" % (type(h).__name__, e))
            finally:
                RIG.in_command_event -= inside_command


class CommandCreatedEvent(Event):
    _takes = CommandCreatedEventHandler


class CommandEvent(Event):
    _takes = CommandEventHandler


class InputChangedEvent(Event):
    _takes = InputChangedEventHandler


class ValidateInputsEvent(Event):
    _takes = ValidateInputsEventHandler


class CustomEvent(Event):
    _takes = CustomEventHandler


class CommandCreatedEventArgs(Obj):
    pass


class CommandEventArgs(Obj):
    pass


class InputChangedEventArgs(Obj):
    pass


class ValidateInputsEventArgs(Obj):
    pass


class CustomEventArgs(Obj):
    pass


# ---------------------------------------------------------------- points, vectors, matrices, curves

def _three(cls):
    def create(x=0.0, y=0.0, z=0.0):
        return cls(None, x=float(x), y=float(y), z=float(z))
    return create


class Point3D(Obj):
    create = staticmethod(lambda x=0.0, y=0.0, z=0.0: Point3D(None, x=float(x), y=float(y), z=float(z)))

    def __repr__(self):
        return "Point3D(%.5f, %.5f, %.5f)" % (self._x, self._y, self._z)


class Vector3D(Obj):
    create = staticmethod(lambda x=0.0, y=0.0, z=0.0: Vector3D(None, x=float(x), y=float(y), z=float(z)))


class Matrix3D(Obj):
    """_o: the origin, _a: the three axes."""

    create = staticmethod(lambda: Matrix3D(None, o=(0.0, 0.0, 0.0), a=((1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0))))

    def setWithCoordinateSystem(self, origin, xAxis, yAxis, zAxis):
        axes = [(v._x, v._y, v._z) for v in (xAxis, yAxis, zAxis)]
        for i in range(3):
            for j in range(3):
                d = sum(p * q for p, q in zip(axes[i], axes[j]))
                if abs(d - (i == j)) > 1e-6:
                    RIG.fault("Matrix3D: the axes are not of length 1 and square to each other")
                    return False
        x, y, z = axes
        cross = (x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0])
        if max(abs(p - q) for p, q in zip(cross, z)) > 1e-6:
            RIG.fault("Matrix3D: a mirrored coordinate system")
            return False
        self._o, self._a = (origin._x, origin._y, origin._z), tuple(axes)
        return True

    def getAsCoordinateSystem(self):
        return (Point3D(None, x=self._o[0], y=self._o[1], z=self._o[2]),) + tuple(Vector3D(None, x=a[0], y=a[1], z=a[2]) for a in self._a)

    def _copy(self):
        return Matrix3D(None, o=self._o, a=self._a)


class ValueInput(Obj):
    createByReal = staticmethod(lambda realValue: ValueInput(None, real=float(realValue)))


class CurveEvaluator3D(Obj):
    """_at(t) for t = 0 .. 1."""

    def getParameterExtents(self):
        return (True, 0.0, 1.0)

    def getStrokes(self, fromParameter, toParameter, tolerance):
        if tolerance <= 0:
            return (False, Vector([]))
        n = 1
        while n < 4096:   # halve the steps until the chords are near enough
            t = [fromParameter + (toParameter - fromParameter) * i / n for i in range(n + 1)]
            far = 0.0
            for a, b in zip(t, t[1:]):
                p, m, q = self._at(a), self._at((a + b) / 2), self._at(b)
                far = max(far, math.dist(m, [(u + v) / 2 for u, v in zip(p, q)]))
            if far <= tolerance and (n > 1 or far < 1e-9):
                break
            n *= 2
        return (True, Vector([Point3D(None, x=p[0], y=p[1], z=0.0) for p in map(self._at, t)]))


class _Curve(object):
    @property
    def evaluator(self):
        return CurveEvaluator3D(None, at=self._at)


def _pt(p):
    return Point3D(None, x=p[0], y=p[1], z=0.0)


class Line3D(Obj):
    startPoint = property(lambda self: _pt(self._a))
    endPoint = property(lambda self: _pt(self._b))
    evaluator = property(lambda self: CurveEvaluator3D(None, at=lambda t: (self._a[0] + (self._b[0] - self._a[0]) * t, self._a[1] + (self._b[1] - self._a[1]) * t)))


class Arc3D(Obj):
    """_c, _r, _from and _sweep: counter-clockwise."""

    startPoint = property(lambda self: _pt(self._at(0)))
    endPoint = property(lambda self: _pt(self._at(1)))
    center = property(lambda self: _pt(self._c))
    radius = property(lambda self: self._r)
    evaluator = property(lambda self: CurveEvaluator3D(None, at=self._at))

    def _at(self, t):
        a = self._from + self._sweep * t
        return (self._c[0] + self._r * math.cos(a), self._c[1] + self._r * math.sin(a))


class Circle3D(Obj):
    center = property(lambda self: _pt(self._c))
    radius = property(lambda self: self._r)
    evaluator = property(lambda self: CurveEvaluator3D(None, at=self._at))

    def _at(self, t):
        return (self._c[0] + self._r * math.cos(2 * math.pi * t), self._c[1] + self._r * math.sin(2 * math.pi * t))


class NurbsCurve3D(Obj):
    evaluator = property(lambda self: CurveEvaluator3D(None, at=self._at))


class BoundingBox3D(Obj):
    minPoint = property(lambda self: Point3D(None, x=self._min[0], y=self._min[1], z=self._min[2]))
    maxPoint = property(lambda self: Point3D(None, x=self._max[0], y=self._max[1], z=self._max[2]))


# ---------------------------------------------------------------- attributes, looks

class Attribute(Obj):
    def deleteMe(self):
        self._take(self._of._items, self, "Attribute.deleteMe")
        self._put("_gone", True)
        return True


class Attributes(Obj):
    def itemByName(self, groupName, name):
        return next((a for a in self._items if (a._group, a._key) == (groupName, name)), None)

    def add(self, groupName, name, value):
        if not groupName or not name:
            RIG.fault("Attributes.add: a group and a name are needed")
        a = self.itemByName(groupName, name)
        if a:
            a._put("_value", value)
            return a
        a = Attribute(self._doc, of=self, group=groupName, key=name, value=value)
        self._insert(self._items, len(self._items), a, "Attributes.add")
        return a


class Appearance(Obj):
    pass


class Appearances(Obj):
    def itemByName(self, name):
        return next((a for a in self._items if a._name_ == name), None)


class MaterialLibrary(Obj):
    pass


class MaterialLibraries(Obj):
    def itemByName(self, name):
        return self._items.get(name)


Appearance.name = property(lambda self: self._name_)


# ---------------------------------------------------------------- documents

class Product(Obj):
    pass


class Document(Obj):
    """_design, _open, _undo; _front: the product in front (the design, or another workspace's)."""

    def _undo_last(self):
        step = self._undo.pop()
        for back in reversed(step.back):
            back()
        return step.name


# ---------------------------------------------------------------- the user interface

class ProgressDialog(Obj):
    def show(self, title, message, minimumValue, maximumValue, delay=0):
        self._shown = True
        RIG.log.append("progress: " + title)
        return True

    def hide(self):
        self._shown = False
        return True


class ToolbarControls(Obj):
    def itemById(self, id):
        return next((c for c in self._items if c._id == id), None)

    def addCommand(self, commandDefinition, positionID="", isBefore=True):
        if self.itemById(commandDefinition._id):
            RIG.fault("ToolbarControls.addCommand: %s is already there" % commandDefinition._id)
            return None
        c = CommandControl(None, id=commandDefinition._id, definition=commandDefinition, isPromoted=False, isPromotedByDefault=False, of=self)
        self._items.append(c)
        return c


class CommandControl(Obj):
    def deleteMe(self):
        self._of._items.remove(self)
        self._gone = True
        return True


class ToolbarPanel(Obj):
    def deleteMe(self):
        self._of._items.remove(self)
        self._gone = True
        return True


class ToolbarPanels(Obj):
    def itemById(self, id):
        return next((p for p in self._items if p._id == id), None)

    def add(self, id, name, positionID="", isBefore=True):
        if any(p._id == id for t in self._workspace._tabs for p in t._toolbarPanels._items):
            return None   # "unique across all panels", null when it could not be made
        p = ToolbarPanel(None, id=id, name=name, of=self, controls=ToolbarControls(None, items=[]))
        self._items.append(p)
        return p


class ToolbarTab(Obj):
    pass


class ToolbarTabs(Obj):
    def itemById(self, id):
        return next((t for t in self._items if t._id == id), None)


class Workspace(Obj):
    pass


class Workspaces(Obj):
    def itemById(self, id):
        return next((w for w in self._items if w._id == id), None)


class CommandDefinition(Obj):
    def execute(self):
        if RIG.in_command_event:
            RIG.fault("CommandDefinition.execute was called inside a command's event")
            raise RuntimeError("not inside a command event")
        self._start()
        return True

    def deleteMe(self):
        if self._native:
            RIG.fault("%s is Fusion's own command" % self._id)
            return False
        self._of._items.remove(self)
        self._gone = True
        return True

    def _start(self):
        """The person presses the button."""
        ui = Application._it._userInterface
        now = ui._running
        if now is not None:
            now._pushed_aside()
        if self._native:
            return None
        cmd = Command(self)
        ui._running = cmd
        self._commandCreated._fire(CommandCreatedEventArgs(None, command=cmd))
        if ui._running is not None and ui._running == cmd and not cmd._inputs:
            cmd._run()   # no inputs: it runs by itself
        return cmd


class CommandDefinitions(Obj):
    def itemById(self, id):
        return next((d for d in self._items if d._id == id), None)

    def addButtonDefinition(self, id, name, tooltip, resourceFolder=""):
        if self.itemById(id):
            RIG.fault("CommandDefinitions.addButtonDefinition: %s exists already" % id)
            raise RuntimeError("3 : the id %s is taken" % id)
        if resourceFolder and not all(os.path.isfile(os.path.join(resourceFolder, n)) for n in ("16x16.png", "32x32.png")):
            RIG.fault("no icons in %s" % resourceFolder)
        d = CommandDefinition(None, id=id, name=name, tooltip=tooltip, folder=resourceFolder, of=self, native=False, commandCreated=CommandCreatedEvent())
        self._items.append(d)
        return d


class CommandInput(Obj):
    def _setup(self, cmd, id, label):
        d = self.__dict__
        for k, v in {"_id": id, "_label": label, "_cmd": cmd, "_isEnabled": True, "_isVisible": True, "_isFullWidth": False, "_tooltip": ""}.items():
            d.setdefault(k, v)
        return self


class TextBoxCommandInput(CommandInput):
    @property
    def formattedText(self):
        return self._html

    @formattedText.setter
    def formattedText(self, v):
        self._html = v

    @property
    def text(self):
        return self._html

    @text.setter
    def text(self, v):
        self._html = v.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class StringValueCommandInput(CommandInput):
    pass


class BoolValueCommandInput(CommandInput):
    pass


class ListItem(Obj):
    pass


ListItem.name = property(lambda self: self._word)


class ListItems(Collection):
    def add(self, name, isSelected, icon="", beforeIndex=-1):
        it = ListItem(None, word=name, index=len(self._items))
        self._items.append(it)
        if isSelected:
            self._of._chosen = it
        return it

    def clear(self):
        self._items, self._of._chosen = [], None
        return True


class DropDownCommandInput(CommandInput):
    @property
    def selectedItem(self):
        return self._chosen


class TableCommandInput(CommandInput):
    def addCommandInput(self, input, row, column, rowSpan=0, columnSpan=0):
        if input._cmd is not self._cmd:
            RIG.fault("TableCommandInput.addCommandInput: an input of another command")
        self._cells[row, column] = input
        return True

    def clear(self):
        for i in self._cells.values():
            self._cmd._inputs.remove(i)
            i._gone = True
        self._cells.clear()
        return True

    rowCount = property(lambda self: len({r for r, _ in self._cells}))


class CommandInputs(Obj):
    def _new(self, cls, id, label, **kw):
        if any(i._id == id for i in self._cmd._inputs):
            RIG.fault("two inputs are called %s" % id)
            return None
        i = cls(None, **kw)._setup(self._cmd, id, label)
        self._cmd._inputs.append(i)
        return i

    def itemById(self, id):
        return next((i for i in self._cmd._inputs if i._id == id), None)

    def addDropDownCommandInput(self, id, name, dropDownStyle):
        i = self._new(DropDownCommandInput, id, name, chosen=None)
        i._listItems = ListItems(None, items=[], of=i)
        return i

    def addTextBoxCommandInput(self, id, name, formattedText, numRows, isReadOnly):
        return self._new(TextBoxCommandInput, id, name, html=formattedText, numRows=numRows, ro=isReadOnly)

    def addTableCommandInput(self, id, name, numberOfColumns, columnRatio):
        return self._new(TableCommandInput, id, name, cells={}, maximumVisibleRows=4)

    def addBoolValueInput(self, id, name, isCheckBox, resourceFolder="", initialValue=False):
        if not isCheckBox and not resourceFolder:
            RIG.fault("addBoolValueInput: a button needs a picture (%s)" % id)
        return self._new(BoolValueCommandInput, id, name, value=initialValue)

    def addStringValueInput(self, id, name, initialValue=""):
        return self._new(StringValueCommandInput, id, name, value=initialValue, isReadOnly=False)


class Command(Obj):
    def __init__(self, definition):
        super().__init__(None, definition=definition, inputs=[], execute=CommandEvent(), destroy=CommandEvent(), inputChanged=InputChangedEvent(), validateInputs=ValidateInputsEvent(),
                         isExecutedWhenPreEmpted=True, isPositionDependent=False, isRepeatable=True, isOKButtonVisible=True, okButtonText="OK", size=None)

    @property
    def commandInputs(self):
        return CommandInputs(None, cmd=self)

    def setDialogInitialSize(self, width, height):
        self._size = (width, height)
        return True

    def setDialogMinimumSize(self, width, height):
        return True

    # -- how it goes on
    def _ok_is_on(self):
        a = ValidateInputsEventArgs(None, areInputsValid=True)
        self._validateInputs._fire(a)
        return a._areInputsValid

    def _run(self):
        """Execute, as one undo step, and end."""
        from ._strict import Step
        app = Application._it
        a = CommandEventArgs(None, command=self, executeFailed=False, executeFailedMessage="")
        doc, step = app._doc_now, Step(self._definition._name_)
        RIG.step = step
        try:
            self._execute._fire(a)
        finally:
            RIG.step = None
        if a._executeFailed:
            for back in reversed(step.back):
                back()
            RIG.log.append("failed: " + a._executeFailedMessage)
        elif step.back and doc is not None:
            doc._undo.append(step)
        self._end()

    def _end(self):
        ui = Application._it._userInterface
        if self._gone:
            return
        a = CommandEventArgs(None, command=self, executeFailed=False, executeFailedMessage="")
        self._destroy._fire(a)
        for i in self._inputs:
            i._gone = True
        self._gone = True
        if ui._running is not None and ui._running == self:
            ui._running = None

    def _pushed_aside(self):
        """Another command starts."""
        if self._isExecutedWhenPreEmpted and self._inputs and self._ok_is_on():
            RIG.log.append("run by starting another command: " + self._definition._id)
            self._run()
        else:
            self._end()


class UserInterface(Obj):
    def messageBox(self, text, title="", buttons=None, icon=None):
        yes_no = buttons is not None and buttons == MessageBoxButtonTypes.YesNoButtonType
        RIG.boxes.append(text)
        if not yes_no:
            return DialogResults.DialogOK
        if not RIG.answers:
            RIG.fault("a question nobody expected: %s" % text)
            return DialogResults.DialogNo
        a = RIG.answers.pop(0)
        return DialogResults.DialogYes if (a(text) if callable(a) else a) else DialogResults.DialogNo

    def createProgressDialog(self):
        return ProgressDialog(None, progressValue=0, isCancelButtonShown=False, wasCancelled=False)

    @property
    def activeCommand(self):
        return self._running._definition._id if self._running is not None else "SelectCommand"


class Application(Obj):
    _it = None

    @staticmethod
    def get():
        return Application._it

    @property
    def activeProduct(self):
        return self._doc_now._front if self._doc_now is not None else None

    @property
    def activeDocument(self):
        return self._doc_now

    def registerCustomEvent(self, eventId):
        if eventId in self._events:
            return None
        self._events[eventId] = CustomEvent()
        return self._events[eventId]

    def unregisterCustomEvent(self, eventId):
        return self._events.pop(eventId, None) is not None

    def fireCustomEvent(self, eventId, additionalInfo=""):
        if eventId not in self._events:
            return False
        with RIG.lock:
            RIG.queue.append((eventId, additionalInfo))
        return True


def _new_application():
    """Fusion has just been started."""
    libs = MaterialLibraries(None, items={"Fusion Appearance Library": MaterialLibrary(None, appearances=Appearances(None, items=[Appearance(None, name_="Paint - Enamel Glossy (Green)")]))})
    ui = UserInterface(None, running=None)
    app = Application(None, userInterface=ui, materialLibraries=libs, events={}, doc_now=None, docs=[])
    ws = Workspace(None, id="FusionSolidEnvironment")
    ws._tabs = []
    for t in ("SolidTab", "ToolsTab"):
        tab = ToolbarTab(None, id=t)
        tab._toolbarPanels = ToolbarPanels(None, items=[], workspace=ws)
        ws._tabs.append(tab)
    ws._toolbarTabs = ToolbarTabs(None, items=ws._tabs)
    ui._workspaces = Workspaces(None, items=[ws])
    ui._commandDefinitions = CommandDefinitions(None, items=[])
    ui._commandDefinitions._items.append(CommandDefinition(None, id="SelectCommand", name_="Select", of=ui._commandDefinitions, native=True, commandCreated=CommandCreatedEvent()))
    Application._it = app
    return app


CommandDefinition._name_ = property(lambda self: self.__dict__.get("_name", self.__dict__.get("_id")))
