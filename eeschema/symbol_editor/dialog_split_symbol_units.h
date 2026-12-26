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

#include <dialog_shim.h>
#include <symbol_split_units.h>

class LIB_SYMBOL;
class SYMBOL_EDIT_FRAME;
class SYMBOL_PREVIEW_WIDGET;
class wxCheckBox;
class wxListCtrl;
class wxSpinCtrl;
class wxStaticText;
class wxStdDialogButtonSizer;

/// Edit > Split into Units...: picks the options, shows the units, and hands back the split symbol.
class DIALOG_SPLIT_SYMBOL_UNITS : public DIALOG_SHIM
{
public:
    DIALOG_SPLIT_SYMBOL_UNITS( SYMBOL_EDIT_FRAME* aParent, const LIB_SYMBOL* aSymbol );
    ~DIALOG_SPLIT_SYMBOL_UNITS() override;

    /// The split symbol, after OK.
    std::unique_ptr<LIB_SYMBOL> TakeSymbol() { return std::move( m_result.symbol ); }

private:
    void rebuild();
    void showUnit( int aUnit );

    const LIB_SYMBOL*       m_symbol;
    SYMBOL_SPLIT_RESULT     m_result;
    wxSpinCtrl*             m_maxPins = nullptr;
    wxCheckBox*             m_stackPower = nullptr;
    wxListCtrl*             m_units = nullptr;
    SYMBOL_PREVIEW_WIDGET*  m_preview = nullptr;
    wxStaticText*           m_notes = nullptr;
    wxStdDialogButtonSizer* m_sdbSizer = nullptr;
};
