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

#pragma once

#include <string>
#include <vector>

#include <datasheet/datasheet_reader.h>

/**
 * A KiCad library-style box symbol from a pin list, drawn the way the vendor-part tidy draws imported symbols
 * (server/src/parts/tidy.rs): supplies on top, grounds and the exposed pad below, reset / boot / clock / debug on the
 * left, outputs, USB and RF on the right, GPIO ports whole and in order, a regulator like its datasheet.  Pins of the
 * same supply or ground name stack in one place, the extra ones hidden and passive (KLC S4.3).
 */
namespace DATASHEET
{

struct SYMBOL_SPEC
{
    std::string      name;          ///< symbol name (the part number)
    std::string      reference = "U";
    std::string      footprint;     ///< "Library:Footprint", may be empty
    std::string      datasheet;     ///< URL or file name
    std::string      description;
    std::string      keywords;
    std::string      fpFilter;      ///< ki_fp_filters, e.g. "LQFP*7x7mm*P0.5mm*"
    std::vector<PIN> pins;
};

/// The KiCad electrical type of a pin from the table's type column and its name.
std::string PinElectricalType( const PIN& aPin );

/// The symbol, as the contents of a .kicad_sym library holding just it.
std::string BuildSymbolLibrary( const SYMBOL_SPEC& aSpec );

/// The symbol alone, "(symbol ...)" as it sits in a library.
std::string BuildSymbol( const SYMBOL_SPEC& aSpec );

} // namespace DATASHEET
