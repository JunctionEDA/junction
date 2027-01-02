/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2022 Andrew Lutsenko, anlutsenko at gmail dot com
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#ifndef PANEL_PACKAGES_AND_SETTINGS_H_
#define PANEL_PACKAGES_AND_SETTINGS_H_

#include "panel_packages_and_updates_base.h"

class PANEL_PACKAGES_AND_UPDATES : public PANEL_PACKAGES_AND_UPDATES_BASE
{
public:
    PANEL_PACKAGES_AND_UPDATES( wxWindow* parent );

    bool TransferDataToWindow() override;
    bool TransferDataFromWindow() override;

private:
    wxCheckBox*   m_cbInstallUpdates;   ///< download newer releases and install them on quit (kicad/desktop_update)
    wxCheckBox*   m_cbDownloadDatasheets;
    wxCheckBox*   m_cbNewerEngines;   ///< run checks and fills on a newer engine from junctioneda.com
    wxStaticText* m_engineInUse;
    wxCheckBox*   m_cbSendCrashReports;   ///< send crash reports to junctioneda.com (common/crash_log.cpp)
};

#endif // PANEL_PACKAGES_AND_SETTINGS_H_
