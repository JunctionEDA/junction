/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */


#pragma once

// Helpers shared by the item applier (pcb_collab_apply.cpp, which also builds into the wasm engine)
// and the frame-bound sync engine (pcb_collab_sync.cpp).

#include <board_item.h>
#include <diff_merge/kicad_diff_types.h>
#include <wx/chartype.h>

namespace PCB_COLLAB_INTERNAL
{

static const wxChar* const traceCollab = wxT( "COLLAB" );

/// Items that never sync: markers are local DRC state, netinfo is netlist
/// metadata (owned by schematic update flows).
inline bool typeSyncs( const BOARD_ITEM* aItem )
{
    return aItem->Type() != PCB_MARKER_T && aItem->Type() != PCB_NETINFO_T;
}


/// Groups and generators transfer too: their sexpr carries the item's own
/// properties, and membership travels beside it as a "groupMembers" uuid list
/// resolved against the receiving board (a lone fragment's member uuids cannot
/// resolve on the parse board).
inline bool typeSupportsSexprTransfer( const BOARD_ITEM* aItem )
{
    return typeSyncs( aItem );
}


inline const char* changeKindWireString( KICAD_DIFF::CHANGE_KIND aKind )
{
    // The server validates against upper-case spellings; the in-tree
    // ChangeKindToString() strings are lower-case, so map explicitly.
    switch( aKind )
    {
    case KICAD_DIFF::CHANGE_KIND::ADDED:    return "ADDED";
    case KICAD_DIFF::CHANGE_KIND::REMOVED:  return "REMOVED";
    case KICAD_DIFF::CHANGE_KIND::MODIFIED: return "MODIFIED";
    default:                    return "MODIFIED";
    }
}

} // namespace PCB_COLLAB_INTERNAL
