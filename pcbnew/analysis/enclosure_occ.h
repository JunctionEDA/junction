/*
 * This program source code file is part of Junction, a KiCad fork.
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
 * @file enclosure_occ.h
 * Builds the enclosure plan's recipe (enclosure.h) with OpenCASCADE and writes it as STEP or STL.  Desktop only:
 * the web builds the same recipe with the part studio's kernel (mechanical/features/board-enclosure.ts).
 * The recipe's Y is the board's (down); the solids are written with Y up, as KiCad's STEP export writes the board.
 */

#ifndef ENCLOSURE_OCC_H
#define ENCLOSURE_OCC_H

#include <string>
#include <vector>

#include "enclosure.h"

namespace ANALYSIS
{

/// Write the plan's bodies (Base, Lid) to one STEP file, each a named part.  Answers an error, or "".
std::string WriteEnclosureStep( const ENCLOSURE_PLAN& aPlan, const std::string& aPath );

/// Write each body to an STL file of its own: aPath with "-base", "-lid" before the extension.  The lid is turned
/// over (top down on the plate) when aPrintable.  Fills aWritten with the files.  Answers an error, or "".
std::string WriteEnclosureStl( const ENCLOSURE_PLAN& aPlan, const std::string& aPath, bool aPrintable,
                               std::vector<std::string>& aWritten );

} // namespace ANALYSIS

#endif
