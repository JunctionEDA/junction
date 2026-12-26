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

#include <memory>
#include <string>
#include <vector>

#include <wx/string.h>

class LIB_SYMBOL;

/**
 * Split into Units: a big symbol (a 200-ball LPDDR4, an FPGA, a 176-pin MCU) redrawn as units by function, each a
 * KiCad library-style box: memory data and command/address per channel, FPGA banks, GPIO ports, buses, control,
 * then power, ground and the unconnected pins.  Every pin keeps its number, name, electrical type, shape, alternate
 * functions and visibility; only where it sits, which unit it is in and its length change.  Pins that were stacked
 * stay stacked.  The planning and the box layout are the datasheet wizard's (common/datasheet/symbol_builder.cpp).
 */
struct SYMBOL_SPLIT_OPTIONS
{
    int  maxPins = 64;          ///< no unit longer than this
    bool stackPower = false;    ///< also stack supply and ground pins of one name (the extra ones hidden)
};

struct SYMBOL_SPLIT_UNIT
{
    wxString name;
    int      pins = 0;
};

struct SYMBOL_SPLIT_RESULT
{
    std::unique_ptr<LIB_SYMBOL>    symbol;     ///< null when it could not be split; error says why
    std::vector<SYMBOL_SPLIT_UNIT> units;
    wxString                       error;
    std::vector<wxString>          notes;
};

SYMBOL_SPLIT_RESULT SplitSymbolIntoUnits( const LIB_SYMBOL& aSymbol, const SYMBOL_SPLIT_OPTIONS& aOptions );

/**
 * Automatic split: a big one-unit symbol coming into a library (a vendor part, File > Import > Symbol, New Symbol from
 * Datasheet, a pinout CSV) is split into units by the rule here, the same on the desktop and in the web editor.
 * Symbols already in a library or placed in a schematic never change on their own.
 */
constexpr int AUTO_SPLIT_DEFAULT_PINS = 64;

/// The pins of a symbol, stacked ones counted once.
int SymbolPinSlots( const LIB_SYMBOL& aSymbol );

/// Whether a symbol coming in should be split: one unit, not derived or a power symbol, and more than \a aMorePins
/// pins (stacked ones counted once).  \a aMorePins <= 0 means the person turned the automatic split off.
bool SymbolNeedsSplit( const LIB_SYMBOL& aSymbol, int aMorePins = AUTO_SPLIT_DEFAULT_PINS );

/// The automatic split: the split symbol when it should split and can, else null (keep the symbol as it is).
SYMBOL_SPLIT_RESULT AutoSplitSymbol( const LIB_SYMBOL& aSymbol, int aMorePins = AUTO_SPLIT_DEFAULT_PINS );

/// What to tell the person: "LPDDR4_X was split into 7 units (Data A, ...)." plus how to change it.
wxString AutoSplitMessage( const wxString& aName, const SYMBOL_SPLIT_RESULT& aResult, bool aUndoable );

/**
 * The same on symbol text, for the web Symbol Editor and the MCP (the schematic engine's jx_datasheet, op
 * "split_units"): { symbol: "(symbol ...)" or a whole .kicad_sym, name?: which symbol of a library, max_pins?,
 * stack_power?, auto?, min_pins? } -> { symbol: "(symbol ...)", name, units: [{ name, pins }], notes, split: true } or
 * { error }.  With auto: true it decides as SymbolNeedsSplit does (more than min_pins, default 64): when it should not
 * split, or the split refuses, the symbol comes back as it was with split: false (and why, as reason).
 */
std::string SplitSymbolUnitsJson( const std::string& aRequestJson );
