# Junction workbench for FreeCAD: pull a Junction board into the document, push mechanical changes back.
import FreeCADGui


class JunctionWorkbench(FreeCADGui.Workbench):
    MenuText = "Junction"
    ToolTip = "Exchange the board with Junction: pull the board, push mechanical changes back as proposals"

    def __init__(self):
        import junction_freecad
        self.__class__.Icon = junction_freecad.icon("junction")

    def Initialize(self):
        import junction_freecad
        junction_freecad.register()
        self.appendToolbar("Junction", junction_freecad.COMMANDS)
        self.appendMenu("Junction", junction_freecad.COMMANDS)

    def GetClassName(self):
        return "Gui::PythonWorkbench"


FreeCADGui.addWorkbench(JunctionWorkbench())
