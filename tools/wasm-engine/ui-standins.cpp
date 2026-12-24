/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * Stand-ins for the editor's windows in the wasm engines (link.sh, link-sch.sh).
 *
 * The engines never open a frame or a dialog, but the engine code names them: a dynamic_cast to PCB_EDIT_FRAME on a
 * frame that is always null, a dialog in a branch that only runs with a GUI.  Linking the real classes brings their
 * vtables, and the vtables bring every method, every panel and every dialog behind them (about half the module).
 * exclude.txt leaves the window objects out; what the engine code still names of them is the class's type
 * information, its vtable or its event table, and those are given here by stand-in classes of the same names.  No
 * object of any of them is ever made (their constructors are not linked: a call to one would stop the module), so
 * nothing reads the stand-in vtables; a dynamic_cast to one of these classes only ever sees a null pointer.
 *
 * This file is linked into the wasm engines only and includes no KiCad header on purpose: these are not the classes.
 */

#include <wx/event.h>

#define JX_STANDIN( NAME )                                                                                             \
    class NAME                                                                                                         \
    {                                                                                                                  \
    public:                                                                                                            \
        virtual void jx_standin();                                                                                     \
    };                                                                                                                 \
    void NAME::jx_standin()                                                                                            \
    {                                                                                                                  \
    }

// frames (typeinfo, for dynamic_cast)
JX_STANDIN( PCB_EDIT_FRAME )
JX_STANDIN( PCB_BASE_FRAME )
JX_STANDIN( PCB_BASE_EDIT_FRAME )
JX_STANDIN( EDA_DRAW_FRAME )
JX_STANDIN( SCH_EDIT_FRAME )
JX_STANDIN( SCH_BASE_FRAME )
JX_STANDIN( SYMBOL_EDIT_FRAME )
JX_STANDIN( FOOTPRINT_EDIT_FRAME )

// widgets (typeinfo)
JX_STANDIN( WX_PROGRESS_REPORTER )
JX_STANDIN( DIALOG_SHIM )

// interactive tools the engines never register (typeinfo, for TOOL_MANAGER::GetTool, which finds none)
JX_STANDIN( PCB_SELECTION_TOOL )
JX_STANDIN( ROUTER_TOOL )

// dialogs a GUI-only branch makes on the stack (vtable)
JX_STANDIN( DIALOG_TUNING_PATTERN_PROPERTIES )
JX_STANDIN( DIALOG_MICROVIA_STACK )
JX_STANDIN( DIALOG_GEN_FOOTPRINT_POSITION )
JX_STANDIN( DIALOG_GENDRILL )
JX_STANDIN( DIALOG_EXPORT_STEP )
JX_STANDIN( DIALOG_EXPORT_IDF3 )
JX_STANDIN( DIALOG_EXPORT_2581 )
JX_STANDIN( DIALOG_PLOT_SCHEMATIC )
JX_STANDIN( DIALOG_KICAD_DIFF )
JX_STANDIN( DIALOG_KICAD_MERGE_3WAY )

// the frames' base: its type information, and the event table KIWAY_PLAYER's chains to
class EDA_BASE_FRAME
{
public:
    static const wxEventTable sm_eventTable;
    virtual void              jx_standin();
};

void EDA_BASE_FRAME::jx_standin()
{
}

static const wxEventTableEntry s_noEvents[] = { wxDECLARE_EVENT_TABLE_TERMINATOR() };
const wxEventTable             EDA_BASE_FRAME::sm_eventTable = { nullptr, s_noEvents };

