"""What Autodesk's API reference says about every member of `adsk` that the Fusion add-in uses.

fake_adsk (the stand-in the add-in is tested on) is built from this table: a member that is not here does not exist
there, a property that is "get" here cannot be set there, and arguments and results are checked against the types.

One line per member:   name | kind | arguments | type of the result or value | source | what matters
  kind       static, method, get (a property that can only be read), set (one that can be read and set), event
  arguments  name:type, "=" behind the type when it can be left out
  type       "?" behind it: the call can give None (the reference says "null")
  source     m  the member's own page was read       o  the list on its object's page was read
             k  not read: the page budget had run out, or the page leaves it out; from general knowledge of the API
Lengths are centimetres and angles radians everywhere in the API.  Read on 2026-12-30.
Pages: https://help.autodesk.com/cloudhelp/ENU/Fusion-360-API/files/<page>.htm (a member's own page: <page>_<member>.htm)

What the user manual settles (pages Threading_UM, Commands_UM, DesignIntent_UM, UserInterface_UM, Attributes_UM,
PythonSpecific_UM, WritingDebugging_UM, ComponentsProxies_UM, CustomEventCommandDialog_Sample):
  - No API call from another thread, not even messageBox; fireCustomEvent is the one that is made for it.  Its handler
    runs in the main thread once Fusion is idle, also while a command's dialog is open.
  - adsk.doEvents is "not appropriate to use in a long term loop" and may crash Fusion.
  - Event handlers have to be kept referenced in Python, or they are never called.
  - All changes made in a command's execute event are one undo step; outside a command each change is its own.
  - A command that is open when the person starts another one is EXECUTED unless isExecutedWhenPreEmpted is False.
  - CommandDefinition.execute must not be called inside a command's event; from a custom event it may.
  - Part designs have no components: addNewComponent fails.  In assembly designs modelling fails.  Hybrid designs do
    both.  Design.designIntent (January 2026) tells, and turns a part design into a hybrid one.
  - A sketch other features use must not be edited with isComputeDeferred on, unless the timeline is rolled back to
    just after the sketch first: it can corrupt the model.
  - To set an extrude's extent the timeline marker has to stand right before the feature (timelineObject.rollTo(True)).
  - Moved occurrences are "pending" until a snapshot is taken; Snapshots.add is only valid while there are some.
  - Attribute values are text, are saved with the file and are never deleted by an edit.
  - A panel's id is unique among all panels, also those on other tabs.
"""

TABLE = """
@core.Application core_Application
get                    | static |                                   | Application        | o |
userInterface          | get    |                                   | UserInterface      | o |
activeProduct          | get    |                                   | Product?           | o | None when nothing is open
activeDocument         | get    |                                   | Document?          | o | None when nothing is open
materialLibraries      | get    |                                   | MaterialLibraries  | o |
registerCustomEvent    | method | eventId:str                       | CustomEvent?       | m | None when the id is taken
unregisterCustomEvent  | method | eventId:str                       | bool               | o |
fireCustomEvent        | method | eventId:str, additionalInfo:str=  | bool               | m | from any thread; True = queued, not yet handled

@core.UserInterface core_UserInterface
messageBox             | method | text:str, title:str=, buttons:MessageBoxButtonTypes=, icon:MessageBoxIconTypes= | DialogResults | m |
workspaces             | get    |                                   | Workspaces         | o |
commandDefinitions     | get    |                                   | CommandDefinitions | o |
activeCommand          | get    |                                   | str                | o | the running command's id, "SelectCommand" when none runs
createProgressDialog   | method |                                   | ProgressDialog     | o |

@core.ProgressDialog core_ProgressDialog
show                   | method | title:str, message:str, minimumValue:int, maximumValue:int, delay:int= | bool | o | %p percent, %v value, %m steps in the message
hide                   | method |                                   | bool               | o |
progressValue          | set    |                                   | int                | o |
isCancelButtonShown    | set    |                                   | bool               | o | False when nothing is said
wasCancelled           | get    |                                   | bool               | o |

@core.Workspaces core_Workspaces
itemById               | method | id:str                            | Workspace?         | k |
@core.Workspace core_Workspace
toolbarTabs            | get    |                                   | ToolbarTabs        | k |
@core.ToolbarTabs core_ToolbarTabs
itemById               | method | id:str                            | ToolbarTab?        | k |
@core.ToolbarTab core_ToolbarTab
toolbarPanels          | get    |                                   | ToolbarPanels      | k |
@core.ToolbarPanels core_ToolbarPanels
itemById               | method | id:str                            | ToolbarPanel?      | k |
add                    | method | id:str, name:str, positionID:str=, isBefore:bool= | ToolbarPanel? | m | the id is unique across all panels; None when it could not be made
@core.ToolbarPanel core_ToolbarPanel
controls               | get    |                                   | ToolbarControls    | o |
deleteMe               | method |                                   | bool               | o |
@core.ToolbarControls core_ToolbarControls
itemById               | method | id:str                            | CommandControl?    | k |
addCommand             | method | commandDefinition:CommandDefinition, positionID:str=, isBefore:bool= | CommandControl? | m | the control's id is the definition's
@core.CommandControl core_CommandControl
isPromoted             | set    |                                   | bool               | o |
isPromotedByDefault    | set    |                                   | bool               | o |
deleteMe               | method |                                   | bool               | o |

@core.CommandDefinitions core_CommandDefinitions
itemById               | method | id:str                            | CommandDefinition? | k |
addButtonDefinition    | method | id:str, name:str, tooltip:str, resourceFolder:str= | CommandDefinition? | m | the id is letters, digits and _ and unique
@core.CommandDefinition core_CommandDefinition
commandCreated         | event  |                                   | CommandCreatedEvent | o |
execute                | method |                                   | bool               | o | not inside a command's event
deleteMe               | method |                                   | bool               | o | only for definitions made through the API

@core.Event core_Event
add                    | method | handler:EventHandler              | bool               | k |
remove                 | method | handler:EventHandler              | bool               | k |
@core.CommandCreatedEvent core_CommandCreatedEvent < Event
@core.CommandEvent core_CommandEvent < Event
@core.InputChangedEvent core_InputChangedEvent < Event
@core.ValidateInputsEvent core_ValidateInputsEvent < Event
@core.CustomEvent core_CustomEvent < Event
@core.CommandCreatedEventArgs core_CommandCreatedEventArgs
command                | get    |                                   | Command            | k |
@core.CommandEventArgs core_CommandEventArgs
command                | get    |                                   | Command            | o |
executeFailed          | set    |                                   | bool               | o | True: the command takes back everything it did
executeFailedMessage   | set    |                                   | str                | o |
@core.InputChangedEventArgs core_InputChangedEventArgs
input                  | get    |                                   | CommandInput       | k |
@core.ValidateInputsEventArgs core_ValidateInputsEventArgs
areInputsValid         | set    |                                   | bool               | k | False: OK is grey
@core.CustomEventArgs core_CustomEventArgs
additionalInfo         | get    |                                   | str                | o |

@core.Command core_Command
commandInputs          | get    |                                   | CommandInputs      | o |
execute                | event  |                                   | CommandEvent       | o |
destroy                | event  |                                   | CommandEvent       | o | always last, however the command ends
inputChanged           | event  |                                   | InputChangedEvent  | o |
validateInputs         | event  |                                   | ValidateInputsEvent | o |
isExecutedWhenPreEmpted | set   |                                   | bool               | m | True unless it is set: starting another command then runs this one
isPositionDependent    | set    |                                   | bool               | m | True: Fusion asks what to do with moved parts first
isRepeatable           | set    |                                   | bool               | o |
isOKButtonVisible      | set    |                                   | bool               | o |
okButtonText           | set    |                                   | str                | o |
setDialogInitialSize   | method | width:int, height:int             | bool               | o |
setDialogMinimumSize   | method | width:int, height:int             | bool               | o |

@core.CommandInputs core_CommandInputs
itemById               | method | id:str                            | CommandInput?      | o |
addDropDownCommandInput | method | id:str, name:str, dropDownStyle:DropDownStyles | DropDownCommandInput? | o |
addTextBoxCommandInput | method | id:str, name:str, formattedText:str, numRows:int, isReadOnly:bool | TextBoxCommandInput? | m | HTML: b, i, br, a.  Retired by two newer ones, "still works as before"; the older versions only have this one
addTableCommandInput   | method | id:str, name:str, numberOfColumns:int, columnRatio:str | TableCommandInput? | m |
addBoolValueInput      | method | id:str, name:str, isCheckBox:bool, resourceFolder:str=, initialValue:bool= | BoolValueCommandInput? | m |
addStringValueInput    | method | id:str, name:str, initialValue:str= | StringValueCommandInput? | o |

@core.CommandInput core_CommandInput
id                     | get    |                                   | str                | o |
isEnabled              | set    |                                   | bool               | o |
isVisible              | set    |                                   | bool               | o |
isFullWidth            | set    |                                   | bool               | o |
tooltip                | set    |                                   | str                | o |
@core.TextBoxCommandInput core_TextBoxCommandInput < CommandInput
formattedText          | set    |                                   | str                | o | HTML
text                   | set    |                                   | str                | o | plain
numRows                | set    |                                   | int                | o |
@core.StringValueCommandInput core_StringValueCommandInput < CommandInput
value                  | set    |                                   | str                | o |
isReadOnly             | set    |                                   | bool               | o |
@core.BoolValueCommandInput core_BoolValueCommandInput < CommandInput
value                  | set    |                                   | bool               | k |
@core.DropDownCommandInput core_DropDownCommandInput < CommandInput
listItems              | get    |                                   | ListItems          | o |
selectedItem           | get    |                                   | ListItem?          | o | None when nothing is selected
@core.ListItems core_ListItems
add                    | method | name:str, isSelected:bool, icon:str=, beforeIndex:int= | ListItem? | m |
clear                  | method |                                   | bool               | o | takes all items off the list
@core.ListItem core_ListItem
index                  | get    |                                   | int                | o |
name                   | set    |                                   | str                | o |
@core.TableCommandInput core_TableCommandInput < CommandInput
addCommandInput        | method | input:CommandInput, row:int, column:int, rowSpan:int=, columnSpan:int= | bool | m | the input is made first, from the command's own inputs
clear                  | method |                                   | bool               | o |
maximumVisibleRows     | set    |                                   | int                | o | 4 unless it is set
rowCount               | get    |                                   | int                | o |

@core.Point3D core_Point3D
create                 | static | x:float=, y:float=, z:float=      | Point3D            | k |
x                      | set    |                                   | float              | k | cm
y                      | set    |                                   | float              | k | cm
z                      | set    |                                   | float              | k | cm
@core.Vector3D core_Vector3D
create                 | static | x:float=, y:float=, z:float=      | Vector3D           | k |
x                      | set    |                                   | float              | k |
y                      | set    |                                   | float              | k |
z                      | set    |                                   | float              | k |
@core.Matrix3D core_Matrix3D
create                 | static |                                   | Matrix3D           | o | the identity
setWithCoordinateSystem | method | origin:Point3D, xAxis:Vector3D, yAxis:Vector3D, zAxis:Vector3D | bool | m |
getAsCoordinateSystem  | method |                                   | tuple              | k | (origin, xAxis, yAxis, zAxis); the page shows no Python line
@core.ValueInput core_ValueInput
createByReal           | static | realValue:float                   | ValueInput         | k | cm, radians
@core.Line3D core_Line3D
startPoint             | get    |                                   | Point3D            | k |
endPoint               | get    |                                   | Point3D            | k |
evaluator              | get    |                                   | CurveEvaluator3D   | k |
@core.Arc3D core_Arc3D
startPoint             | get    |                                   | Point3D            | o |
endPoint               | get    |                                   | Point3D            | o |
center                 | set    |                                   | Point3D            | o |
radius                 | set    |                                   | float              | o | cm
evaluator              | get    |                                   | CurveEvaluator3D   | o |
@core.Circle3D core_Circle3D
center                 | get    |                                   | Point3D            | k |
radius                 | get    |                                   | float              | k | cm
evaluator              | get    |                                   | CurveEvaluator3D   | k |
@core.NurbsCurve3D core_NurbsCurve3D
evaluator              | get    |                                   | CurveEvaluator3D   | k |
@core.CurveEvaluator3D core_CurveEvaluator3D
getParameterExtents    | method |                                   | tuple              | m | (ok, first, last)
getStrokes             | method | fromParameter:float, toParameter:float, tolerance:float | tuple | m | (ok, points)
@core.BoundingBox3D core_BoundingBox3D
minPoint               | get    |                                   | Point3D            | k |
maxPoint               | get    |                                   | Point3D            | k |

@core.Attributes core_Attributes
itemByName             | method | groupName:str, name:str           | Attribute?         | o |
add                    | method | groupName:str, name:str, value:str | Attribute         | o | an attribute of that name gets the new value
@core.Attribute core_Attribute
value                  | set    |                                   | str                | k |
deleteMe               | method |                                   | bool               | m |

@core.MaterialLibraries core_MaterialLibraries
itemByName             | method | name:str                          | MaterialLibrary?   | k |
@core.MaterialLibrary core_MaterialLibrary
appearances            | get    |                                   | Appearances        | k |
@core.Appearances core_Appearances
itemByName             | method | name:str                          | Appearance?        | k |
@core.Appearance core_Appearance
name                   | get    |                                   | str                | k |

@core.Product core_Product
productType            | get    |                                   | str                | o |
@core.Document core_Document
name                   | get    |                                   | str                | k |

@fusion.Design fusion_Design < Product
rootComponent          | get    |                                   | Component          | o |
designType             | set    |                                   | DesignTypes        | o | direct designs have no timeline and keep no features
designIntent           | set    |                                   | DesignIntentTypes  | m | since January 2026: part, assembly or hybrid
attributes             | get    |                                   | Attributes         | o |
snapshots              | get    |                                   | Snapshots          | o |
timeline               | get    |                                   | Timeline           | m |
activeEditObject       | get    |                                   | Base               | o | a component, or the sketch that is being edited

@fusion.Snapshots fusion_Snapshots
hasPendingSnapshot     | get    |                                   | bool               | o |
add                    | method |                                   | Snapshot           | o | only while hasPendingSnapshot is True
@fusion.Snapshot fusion_Snapshot
@fusion.Timeline fusion_Timeline
count                  | get    |                                   | int                | o |
markerPosition         | set    |                                   | int                | o | 0 is the start, count the end
moveToEnd              | method |                                   | bool               | o |
@fusion.TimelineObject fusion_TimelineObject
rollTo                 | method | rollBefore:bool                   | bool               | m | the marker goes right before (True) or after (False) this one
index                  | get    |                                   | int                | o | -1 inside a collapsed group

@fusion.Component fusion_Component
name                   | set    |                                   | str                | o |
attributes             | get    |                                   | Attributes         | o |
occurrences            | get    |                                   | Occurrences        | o |
allOccurrences         | get    |                                   | OccurrenceList     | o | at every level
sketches               | get    |                                   | Sketches           | o |
features               | get    |                                   | Features           | o |
bRepBodies             | get    |                                   | BRepBodies         | o |
xYConstructionPlane    | get    |                                   | ConstructionPlane  | o |
@fusion.ConstructionPlane fusion_ConstructionPlane
@fusion.Occurrences fusion_Occurrences
count                  | get    |                                   | int                | o |
item                   | method | index:int                         | Occurrence?        | o |
addNewComponent        | method | transform:Matrix3D                | Occurrence?        | m | fails in part and assembly designs
@fusion.OccurrenceList fusion_OccurrenceList
count                  | get    |                                   | int                | k |
item                   | method | index:int                         | Occurrence?        | k |
@fusion.Occurrence fusion_Occurrence
name                   | get    |                                   | str                | o |
component              | get    |                                   | Component          | o |
attributes             | get    |                                   | Attributes         | o |
transform2             | set    |                                   | Matrix3D           | m | since January 2022; Occurrence.transform is retired: "returns the incorrect results"
isGroundToParent       | set    |                                   | bool               | m | since May 2024
isReferencedComponent  | get    |                                   | bool               | o | an external component
nativeObject           | get    |                                   | Occurrence?        | o | None when it is the native one
deleteMe               | method |                                   | bool               | o | also its component, when this was the last one

@fusion.Sketches fusion_Sketches
count                  | get    |                                   | int                | k |
item                   | method | index:int                         | Sketch?            | k |
add                    | method | planarEntity:ConstructionPlane, occurrenceForCreation:Occurrence= | Sketch? | m |
@fusion.Sketch fusion_Sketch
name                   | set    |                                   | str                | o |
attributes             | get    |                                   | Attributes         | o |
isComputeDeferred      | set    |                                   | bool               | m | not on a sketch in use, unless the timeline is rolled back to it
isLightBulbOn          | set    |                                   | bool               | o |
sketchCurves           | get    |                                   | SketchCurves       | o |
profiles               | get    |                                   | Profiles           | o | the ones computed now
timelineObject         | get    |                                   | TimelineObject     | o |
deleteMe               | method |                                   | bool               | o |
@fusion.SketchCurves fusion_SketchCurves
count                  | get    |                                   | int                | o |
item                   | method | index:int                         | SketchCurve?       | o |
sketchLines            | get    |                                   | SketchLines        | o |
sketchArcs             | get    |                                   | SketchArcs         | o |
sketchCircles          | get    |                                   | SketchCircles      | o |
@fusion.SketchLines fusion_SketchLines
addByTwoPoints         | method | startPoint:Point3D|SketchPoint, endPoint:Point3D|SketchPoint | SketchLine? | m |
@fusion.SketchArcs fusion_SketchArcs
addByThreePoints       | method | startPoint:Point3D|SketchPoint, point:Point3D, endPoint:Point3D|SketchPoint | SketchArc? | m |
@fusion.SketchCircles fusion_SketchCircles
addByCenterRadius      | method | centerPoint:Point3D|SketchPoint, radius:float | SketchCircle? | m | cm
@fusion.SketchCurve fusion_SketchCurve
attributes             | get    |                                   | Attributes         | o |
isConstruction         | set    |                                   | bool               | o |
isReference            | get    |                                   | bool               | o | projected from other geometry
deleteMe               | method |                                   | bool               | o |
@fusion.SketchLine fusion_SketchLine < SketchCurve
startSketchPoint       | get    |                                   | SketchPoint        | o |
endSketchPoint         | get    |                                   | SketchPoint        | o |
geometry               | get    |                                   | Line3D             | o |
@fusion.SketchArc fusion_SketchArc < SketchCurve
startSketchPoint       | get    |                                   | SketchPoint        | o | arcs run counter-clockwise: not always the point they were drawn from
endSketchPoint         | get    |                                   | SketchPoint        | o |
centerSketchPoint      | get    |                                   | SketchPoint        | o |
geometry               | get    |                                   | Arc3D              | o |
@fusion.SketchCircle fusion_SketchCircle < SketchCurve
centerSketchPoint      | get    |                                   | SketchPoint        | o |
radius                 | set    |                                   | float              | o | cm
geometry               | get    |                                   | Circle3D           | o |
@fusion.SketchFittedSpline fusion_SketchFittedSpline < SketchCurve
geometry               | get    |                                   | NurbsCurve3D       | k |
@fusion.SketchPoint fusion_SketchPoint
geometry               | get    |                                   | Point3D            | o |
move                   | method | translation:Vector3D              | bool               | m | keeps to the sketch's constraints
@fusion.Profiles fusion_Profiles
count                  | get    |                                   | int                | k |
item                   | method | index:int                         | Profile?           | k |
@fusion.Profile fusion_Profile
areaProperties         | method | accuracy:CalculationAccuracy=     | AreaProperties     | m |
profileLoops           | get    |                                   | ProfileLoops       | o |
@fusion.AreaProperties fusion_AreaProperties
area                   | get    |                                   | float              | k | cm2
@fusion.ProfileLoops fusion_ProfileLoops
count                  | get    |                                   | int                | k |
item                   | method | index:int                         | ProfileLoop?       | k |
@fusion.ProfileLoop fusion_ProfileLoop
isOuter                | get    |                                   | bool               | o |
profileCurves          | get    |                                   | ProfileCurves      | o |
@fusion.ProfileCurves fusion_ProfileCurves
count                  | get    |                                   | int                | k |
item                   | method | index:int                         | ProfileCurve?      | k |
@fusion.ProfileCurve fusion_ProfileCurve
geometry               | get    |                                   | Base               | o |
sketchEntity           | get    |                                   | SketchCurve        | o |

@fusion.Features fusion_Features
extrudeFeatures        | get    |                                   | ExtrudeFeatures    | k |
@fusion.ExtrudeFeatures fusion_ExtrudeFeatures
count                  | get    |                                   | int                | k |
item                   | method | index:int                         | ExtrudeFeature?    | k |
addSimple              | method | profile:Profile, distance:ValueInput, operation:FeatureOperations | ExtrudeFeature? | m |
@fusion.ExtrudeFeature fusion_ExtrudeFeature
name                   | set    |                                   | str                | o |
attributes             | get    |                                   | Attributes         | o |
bodies                 | get    |                                   | BRepBodies         | o |
extentOne              | set    |                                   | ExtentDefinition?  | m | to set it the marker has to stand right before the feature
profile                | set    |                                   | Profile?           | m | None when the feature is not parametric
timelineObject         | get    |                                   | TimelineObject?    | o |
deleteMe               | method |                                   | bool               | o |
@fusion.ExtentDefinition fusion_ExtentDefinition
@fusion.DistanceExtentDefinition fusion_DistanceExtentDefinition < ExtentDefinition
distance               | get    |                                   | ModelParameter     | o | the depth is changed through its value
@fusion.ModelParameter fusion_ModelParameter
value                  | set    |                                   | float              | k | cm
@fusion.BRepBodies fusion_BRepBodies
count                  | get    |                                   | int                | k |
item                   | method | index:int                         | BRepBody?          | k |
@fusion.BRepBody fusion_BRepBody
name                   | set    |                                   | str                | o |
attributes             | get    |                                   | Attributes         | o |
appearance             | set    |                                   | Appearance?        | o |
boundingBox            | get    |                                   | BoundingBox3D      | o | cm
deleteMe               | method |                                   | bool               | o |
"""

# Every object also has these (PythonSpecific_UM and each object's page).
COMMON = """
isValid    | get    |          | bool | o | False once it was deleted or its document was closed
objectType | get    |          | str  | o | "adsk::core::Circle3D"
classType  | static |          | str  | o | the same text, from the class
cast       | static | arg:any  | any? | o | None when it is not one
"""

# name -> value (source: k, but for DesignIntentTypes, whose page was read)
ENUMS = {
    "core.MessageBoxButtonTypes": {"OKButtonType": 0, "OKCancelButtonType": 1, "RetryCancelButtonType": 2, "YesNoButtonType": 3, "YesNoCancelButtonType": 4},
    "core.MessageBoxIconTypes": {"NoIconIconType": 0, "QuestionIconType": 1, "InformationIconType": 2, "WarningIconType": 3, "CriticalIconType": 4},
    "core.DialogResults": {"DialogError": -1, "DialogOK": 0, "DialogCancel": 1, "DialogYes": 2, "DialogNo": 3},
    "core.DropDownStyles": {"CheckBoxDropDownStyle": 0, "LabeledIconDropDownStyle": 1, "TextListDropDownStyle": 2},
    "fusion.DesignTypes": {"DirectDesignType": 0, "ParametricDesignType": 1},
    "fusion.DesignIntentTypes": {"PartDesignIntentType": 0, "AssemblyDesignIntentType": 1, "HybridDesignIntentType": 2},
    "fusion.CalculationAccuracy": {"LowCalculationAccuracy": 0, "MediumCalculationAccuracy": 1, "HighCalculationAccuracy": 2, "VeryHighCalculationAccuracy": 3},
    "fusion.FeatureOperations": {"JoinFeatureOperation": 0, "CutFeatureOperation": 1, "IntersectFeatureOperation": 2, "NewBodyFeatureOperation": 3, "NewComponentFeatureOperation": 4},
}

SOURCES = {"m": "the member's own page", "o": "its object's page", "k": "not read, general knowledge"}


def _line(cls, page, text):
    name, kind, args, typ, src, note = [p.strip() for p in (text.replace("Point3D|SketchPoint", "Point3D/SketchPoint") + " |" * 5).split("|")[:6]]
    out = []
    for a in filter(None, (x.strip() for x in args.split(","))):
        n, t = a.split(":")
        out.append({"name": n, "type": t.rstrip("=").replace("/", "|"), "optional": t.endswith("=")})
    return name, {"kind": kind, "args": out, "type": typ.rstrip("?"), "none": typ.endswith("?"), "source": src, "note": note,
                  "page": "%s_%s" % (page, name) if src == "m" else page}


def load():
    """{"core.Application": {"page", "base", "members": {name: {kind, args, type, none, source, page, note}}}}"""
    ref, cur = {}, None
    for text in TABLE.splitlines():
        if not text.strip():
            continue
        if text[0] == "@":
            words = text[1:].split()
            cur = ref[words[0]] = {"page": words[1], "base": words[3] if len(words) > 3 else None, "members": {}}
            cls = words[0]
            continue
        name, m = _line(cls, cur["page"], text)
        cur["members"][name] = m
    common = dict(_line("any", "PythonSpecific_UM", t) for t in COMMON.splitlines() if t.strip())
    for name, c in ref.items():
        own, base = dict(common), c["base"]
        while base:
            b = ref.get("core." + base) or ref["fusion." + base]
            own.update({k: v for k, v in b["members"].items() if k not in own or k in common})
            base = b["base"]
        own.update(c["members"])
        c["members"] = own
    return ref


if __name__ == "__main__":
    import json
    print(json.dumps({"members": load(), "enums": ENUMS}, indent=1))
