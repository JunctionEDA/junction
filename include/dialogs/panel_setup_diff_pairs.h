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

#ifndef PANEL_SETUP_DIFF_PAIRS_H
#define PANEL_SETUP_DIFF_PAIRS_H

#include <memory>

#include <wx/panel.h>

class NET_SETTINGS;
class STD_BITMAP_BUTTON;
class WX_GRID;


/**
 * Schematic Setup / Board Setup > Project > Differential Pairs: the pairs the project names
 * outright (NET_SETTINGS::GetExplicitDiffPairs).  A pair listed here is a differential pair
 * whatever its two nets are called; every other net pairs by its suffix as before.
 */
class PANEL_SETUP_DIFF_PAIRS : public wxPanel
{
public:
    PANEL_SETUP_DIFF_PAIRS( wxWindow* aParent, std::shared_ptr<NET_SETTINGS> aSettings );
    ~PANEL_SETUP_DIFF_PAIRS() override;

    bool TransferDataToWindow() override;
    bool TransferDataFromWindow() override;
    bool Validate() override;

    /// Take the list of another project (Import Settings from Another Project).
    void ImportSettingsFrom( const std::shared_ptr<NET_SETTINGS>& aSettings );

private:
    enum COL
    {
        COL_NAME = 0,
        COL_POSITIVE,
        COL_NEGATIVE
    };

    void load( const NET_SETTINGS& aSettings );

    std::shared_ptr<NET_SETTINGS> m_settings;
    WX_GRID*                      m_grid;
    STD_BITMAP_BUTTON*            m_addButton;
    STD_BITMAP_BUTTON*            m_removeButton;
};

#endif // PANEL_SETUP_DIFF_PAIRS_H
