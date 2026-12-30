// This file is part of Junction, a KiCad fork. SPDX-License-Identifier: GPL-3.0-or-later

#pragma once

#include <collab/collab_vendor_parts.h>
#include <wx/panel.h>

class wxCheckBox;
class wxStaticText;

/**
 * Shared by Choose Symbol and Choose Footprint. Source choices follow the account.
 * LCSC assembly classes and the current query's results belong to this chooser.
 */
class VENDOR_SEARCH_FILTERS : public wxPanel
{
public:
    VENDOR_SEARCH_FILTERS( wxWindow* aParent, const wxString& aServerUrl, const wxString& aToken,
                           std::function<void()> aChanged );

    void Sync();
    void ClearSearch() { m_search.Clear(); }
    void Search( const wxString& aQuery,
                 std::function<void( const nlohmann::json&, bool )> aUpdate );

private:
    void fitRows();

    wxString                            m_serverUrl;
    wxString                            m_token;
    wxStaticText*                       m_summary;
    std::map<std::string, wxCheckBox*>  m_sources;
    std::map<std::string, wxCheckBox*>  m_assembly;
    COLLAB_VENDOR_PARTS::CHOOSER_SEARCH m_search;
};
