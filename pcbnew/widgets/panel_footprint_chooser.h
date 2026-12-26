/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2023 CERN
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
#ifndef PANEL_FOOTPRINT_CHOOSER_H
#define PANEL_FOOTPRINT_CHOOSER_H

#include <wx/toplevel.h>
#include <widgets/lib_tree.h>
#include <fp_tree_model_adapter.h>
#include <widgets/footprint_preview_widget.h>
#include <collab/collab_vendor_parts.h>

#include <atomic>
#include <map>
#include <memory>
#include <set>
#include <nlohmann/json.hpp>

class wxTimer;
class wxSplitterWindow;
class wxBoxSizer;

class PCB_BASE_FRAME;
class FOOTPRINT;

// When a new footprint is selected, a custom event is sent, for instance to update
// 3D viewer. So declare a FP_SELECTION_EVENT event
wxDECLARE_EVENT(FP_SELECTION_EVENT, wxCommandEvent);

class PANEL_FOOTPRINT_CHOOSER : public wxPanel
{
public:
    /**
     * Create dialog to choose component.
     *
     * @param aFrame  the parent frame (usually a PCB_EDIT_FRAME or FOOTPRINT_CHOOSER_FRAME)
     * @param aParent the parent window (usually a DIALOG_SHIM or FOOTPRINT_CHOOSER_FRAME)
     * @param aFootprintHistoryList is the list of previously chosen footprints.
     * @param aFilter is the footprint list filter.
     * @param aAcceptHandler a handler to be called on double-click of a footprint
     * @param aEscapeHandler a handler to be called on \<ESC\>
     */
    PANEL_FOOTPRINT_CHOOSER( PCB_BASE_FRAME* aFrame, wxTopLevelWindow* aParent,
                             const wxArrayString& aFootprintHistoryList,
                             std::function<bool( LIB_TREE_NODE& )> aFilter,
                             std::function<void()> aAcceptHandler,
                             std::function<void()> aEscapeHandler );

    ~PANEL_FOOTPRINT_CHOOSER();

    void OnChar( wxKeyEvent& aEvent );

    void FinishSetup();

    void SetPreselect( const LIB_ID& aPreselect );

    /**
     * To be called after this dialog returns from ShowModal().
     *
     * @return the #LIB_ID of the symbol that has been selected.
     */
    LIB_ID GetSelectedLibId() const;

    int GetItemCount() const { return m_adapter->GetItemCount(); }

    wxWindow* GetFocusTarget() const { return m_tree->GetFocusTarget(); }

    wxSizer* GetFiltersSizer() const { return m_tree->GetFiltersSizer(); }

    void Regenerate() { m_tree->Regenerate( true ); }

    /**
     * Before the chooser closes with OK: when a vendor part (LCSC, Mouser, DigiKey, Farnell) is
     * the selection, keep its footprint in the project's vendor library so GetSelectedLibId()
     * names it.
     *
     * @return false, having said why, when it could not be kept (the chooser stays open).
     */
    bool AcceptVendorPart();

    FOOTPRINT_PREVIEW_WIDGET* GetViewerPanel() const { return m_preview_ctrl; }

    wxSplitterWindow* GetVerticalSpliter() const { return m_vsplitter; }

    wxPanel* GetDetailsPanel() const { return m_detailsPanel; }

protected:
    static constexpr int DblClickDelay = 100; // milliseconds

    void OnDetailsCharHook( wxKeyEvent& aEvt );
    void onCloseTimer( wxTimerEvent& aEvent );
    void onOpenLibsTimer( wxTimerEvent& aEvent );

    /**
     * Handle parent frame menu events to block tree preview
     */
    void onMenuOpen( wxMenuEvent& aEvent );
    void onMenuClose( wxMenuEvent& aEvent );

    void onFootprintSelected( wxCommandEvent& aEvent );

    /**
     * Handle the selection of an item. This is called when either the search
     * box or the tree receive an Enter, or the tree receives a double click.
     * If the item selected is a category, it is expanded or collapsed; if it
     * is a component, the component is picked.
     */
    void onFootprintChosen( wxCommandEvent& aEvent );

    // Vendor parts: the collaboration server's search of LCSC, Mouser, DigiKey and Farnell,
    // listed as the "Vendors" group of the tree while a search is typed (the web chooser's
    // vendor source)
    void onSearchText( wxCommandEvent& aEvent );
    void onVendorTimer( wxTimerEvent& aEvent );
    /// Show in Search changed (or became known): libraries and vendors are listed again as it says
    void applyShownSources();
    void setVendorGroup( const wxString& aDesc, bool aSearching = false );
    void showVendorResults( const nlohmann::json& aAnswer, bool aDone = true );
    /// Lists the vendor parts placed lately in the Vendors group (the search box is empty).
    void showRecentVendorParts();
    void selectVendorRow( int aRow );
    void showVendorPart( const nlohmann::json& aPart );
    void clearVendorSelection();
    std::string vendorKey( int aRow ) const;

public:
    wxPanel*                  m_RightPanel;
    wxBoxSizer*               m_RightPanelSizer;

    const FOOTPRINT*          m_CurrFootprint;

protected:
    wxPanel*                  m_detailsPanel;
    wxTimer*                  m_dbl_click_timer;
    wxTimer*                  m_open_libs_timer;
    wxSplitterWindow*         m_hsplitter;
    wxSplitterWindow*         m_vsplitter;

    wxObjectDataPtr<LIB_TREE_MODEL_ADAPTER> m_adapter;

    FOOTPRINT_PREVIEW_WIDGET*               m_preview_ctrl;
    LIB_TREE*                               m_tree;
    HTML_WINDOW*                            m_details;

    PCB_BASE_FRAME*                         m_frame;
    std::function<bool( LIB_TREE_NODE& )>   m_filter;
    std::function<void()>                   m_acceptHandler;
    std::function<void()>                   m_escapeHandler;

    LIB_ID m_preselect;

    std::vector<std::unique_ptr<FOOTPRINT>> m_historyFootprints;

    LIB_TREE_NODE_LIBRARY*                  m_vendorGroup = nullptr;
    COLLAB_VENDOR_PARTS::TREE_ROWS          m_vendorRows;
    wxTimer*                                m_vendorTimer = nullptr;
    std::shared_ptr<std::atomic<bool>>      m_vendorAlive;
    unsigned                                m_vendorGeneration = 0;
    wxString                                m_vendorQuery;      ///< what the group shows results for
    wxString                                m_vendorTypedQuery;   ///< the search text last seen by onSearchText
    wxString                                m_vendorSearchingFor; ///< the text being searched for, while busy
    wxString                                m_vendorNickname;   ///< the project's vendor library
    nlohmann::json                          m_vendorResults;    ///< the search answer's "results"
    std::map<std::string, nlohmann::json>   m_vendorParts;      ///< fetched parts, by vendor:id
    std::set<std::string>                   m_vendorFetching;   ///< parts on their way
    int                                     m_vendorRow = -1;   ///< the selected result, or -1
    bool                                    m_vendorAcceptWhenFetched = false;
    LIB_ID                                  m_vendorLibId;      ///< the kept footprint
    std::shared_ptr<FOOTPRINT>              m_vendorFootprint;  ///< the selected part's footprint
};

#endif /* PANEL_FOOTPRINT_CHOOSER_H */
