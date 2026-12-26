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

struct LAYOUT_OPTIONS
{
    bool stack = true;      ///< supply and ground pins of one name stack in one place, the extra ones hidden
    /// A symbol unit of its own (Split into Units): a long row of supplies or grounds turns into a column on the left
    /// or right, and the pins are shared out so the two sides come out about as long as each other.
    bool unit = false;
};

/// Where one pin goes: millimetres, Y up, the angle the pin points from its end towards the body (0 = right), as a
/// .kicad_sym writes them.
struct PLACED_PIN
{
    size_t pin;             ///< index into the pins laid out
    double x, y;
    int    angle;
    double length;
    bool   stacked;         ///< stacked under another pin of the same name (hidden)
};

struct PIN_LAYOUT
{
    std::vector<PLACED_PIN> pins;
    double                  x0 = 0, y0 = 0, x1 = 0, y1 = 0;   ///< the body
    double                  bbox[4] = { 0, 0, 0, 0 };          ///< body and pin ends: xmin, ymin, xmax, ymax
};

/// The pins laid out round a box the way BuildSymbol draws it.
PIN_LAYOUT LayoutPins( const std::vector<PIN>& aPins, const LAYOUT_OPTIONS& aOptions = LAYOUT_OPTIONS() );

/// One unit of a symbol split by function.
struct UNIT_PLAN
{
    std::string         name;   ///< "Data A", "CA/Clock A", "Bank 34", "Port A", "Power", "Ground", "NC/DNU"
    std::vector<size_t> pins;   ///< indices into the pins
};

/**
 * Split into Units: the pins of a big symbol shared out into units by what they do, the way KiCad's own multi-unit
 * symbols are (Memory_RAM, FPGA_Xilinx, MCU_ST): memory data byte lanes and command/address per channel, FPGA banks
 * and transceivers, GPIO ports, the buses, control, clock and debug pins, then power, ground and the unconnected
 * pins last.  Small groups are merged and none is longer than \a aMaxPins (0 = 64).
 */
std::vector<UNIT_PLAN> PlanUnits( const std::vector<PIN>& aPins, size_t aMaxPins = 0 );

} // namespace DATASHEET
