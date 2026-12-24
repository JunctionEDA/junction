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

#include <vector>

#include <kiid.h>
#include <lset.h>
#include <wx/string.h>

class BOARD;
class ZONE;

/**
 * Shapes as keep-outs (Junction; Altium's Keep-Out layer).
 *
 * Name a user layer "Keep-Out" in Board Setup > Board Editor Layers and every graphic shape drawn
 * on it keeps copper out of the shape on every copper layer: tracks, vias, pads and copper pours.
 * A rectangle, a circle or a polygon keeps copper out of its whole area (filled or not); a line,
 * an arc or a curve is a barrier as wide as its stroke.  "F.Keep-Out" / "Top Keep-Out" limits the
 * layer to the front copper, "B.Keep-Out" / "Bottom Keep-Out" to the back, "In1.Cu Keep-Out" to
 * that one layer.  The name is part of the board file, so the setting travels with the board.
 *
 * Each such shape stands for a rule area that allows none of those, made here and owned here (not
 * an item of the board, so the file is not touched): DRC (its implicit keepout rules), the
 * router's world and the zone filler take these areas with the board's own.  A rule area of a
 * footprint's shape belongs to the footprint, as a footprint's keepout zone does.  The area's id
 * is the shape's, so a violation names the shape.
 *
 * The web editor's keepout-layer.ts reads the same names (it draws the hatching).
 */
namespace KEEPOUT_SHAPES
{
/// The copper layers a user layer named aName keeps clear; empty when it is not a keep-out layer.
LSET Targets( const wxString& aName, const LSET& aCopper );

/**
 * The board's keep-out shape areas, made again from the board when its shapes or layer names
 * changed since the last call.  Areas made earlier stay alive until the board is gone (a router
 * world or a DRC rule may still point at one).
 */
const std::vector<ZONE*>& Zones( const BOARD* aBoard );

/// The area made for the shape aShapeId by the last Zones() call, or nullptr.
ZONE* Find( const BOARD* aBoard, const KIID& aShapeId );

/// The board is being deleted: its areas go with it.
void Forget( const BOARD* aBoard );
} // namespace KEEPOUT_SHAPES
