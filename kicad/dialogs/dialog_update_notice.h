/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2023 Mark Roszko <mark.roszko@gmail.com>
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

#ifndef DIALOG_UPDATE_NOTICE_H
#define DIALOG_UPDATE_NOTICE_H

#include <dialogs/dialog_update_notice_base.h>

#include <functional>

/**
 * Says that a newer Junction is out, to a person who asked with Help > Check for Updates...
 *
 * ShowModal() returns wxID_YES for Install or Download, wxID_NO for Skip This Version, anything else for Later.
 */
class DIALOG_UPDATE_NOTICE : public DIALOG_UPDATE_NOTICE_BASE
{
public:
    /**
     * @param aMore is a further sentence, such as why this copy cannot update itself.  It may be empty.
     * @param aCanInstall offers Install instead of Download.
     * @param aShowDetails opens the release's page.  The dialog stays open.
     */
    DIALOG_UPDATE_NOTICE( wxWindow* aWindow, const wxString& aNewVersion, const wxString& aMore, bool aCanInstall,
                          std::function<void()> aShowDetails );

private:
    virtual void OnSkipThisVersionClicked( wxCommandEvent& aEvent ) override;
    virtual void OnBtnRemindMeClicked( wxCommandEvent& aEvent ) override;
    virtual void OnBtnDetailsPageClicked( wxCommandEvent& aEvent ) override;
    virtual void OnBtnDownloadsPageClicked( wxCommandEvent& aEvent ) override;

    std::function<void()> m_showDetails;
};

#endif
