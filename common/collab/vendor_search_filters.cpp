// This file is part of Junction, a KiCad fork. SPDX-License-Identifier: GPL-3.0-or-later

#include <collab/vendor_search_filters.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/config.h>
#include <wx/stattext.h>
#include <wx/wrapsizer.h>


VENDOR_SEARCH_FILTERS::VENDOR_SEARCH_FILTERS( wxWindow* aParent, const wxString& aServerUrl,
                                               const wxString& aToken, std::function<void()> aChanged ) :
        wxPanel( aParent ),
        m_serverUrl( aServerUrl ),
        m_token( aToken )
{
    auto* layout = new wxBoxSizer( wxVERTICAL );
    auto* sources = new wxWrapSizer( wxHORIZONTAL );
    auto* assembly = new wxWrapSizer( wxHORIZONTAL );
    auto* toggle = new wxButton( this, wxID_ANY, wxS( "\u25be " ) + _( "Filters" ),
                                 wxDefaultPosition, wxDefaultSize, wxBU_EXACTFIT | wxBORDER_NONE );
    auto* lcscLabel = new wxStaticText( this, wxID_ANY, wxS( "LCSC" ), wxDefaultPosition,
                                        wxDefaultSize, wxALIGN_RIGHT );
    const int gap = FromDIP( 8 );

    toggle->SetWindowVariant( wxWINDOW_VARIANT_SMALL );
    lcscLabel->SetWindowVariant( wxWINDOW_VARIANT_SMALL );
    const int labelWidth = std::max( toggle->GetBestSize().x, lcscLabel->GetBestSize().x );
    toggle->SetMinSize( wxSize( labelWidth, -1 ) );
    lcscLabel->SetMinSize( wxSize( labelWidth, -1 ) );
    sources->Add( toggle, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, gap );
    assembly->Add( lcscLabel, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, gap );

    auto addSource = [&]( const std::string& aId, const wxString& aLabel )
    {
        auto* box = new wxCheckBox( this, wxID_ANY, aLabel );
        box->SetWindowVariant( wxWINDOW_VARIANT_SMALL );
        sources->Add( box, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, gap );
        m_sources[aId] = box;
        box->Bind( wxEVT_CHECKBOX, [this, aId, aChanged]( wxCommandEvent& aEvent )
        {
            COLLAB_VENDOR_PARTS::SetSourceShown( aId, aEvent.IsChecked(), this, m_serverUrl,
                                                 m_token, aChanged );
        } );
    };

    addSource( "kicad", wxS( "KiCad" ) );
    addSource( "lcsc", wxS( "LCSC" ) );
    addSource( "digikey", wxS( "DigiKey" ) );
    addSource( "mouser", wxS( "Mouser" ) );
    addSource( "farnell", wxS( "Farnell" ) );
    m_sources.at( "kicad" )->SetToolTip( _( "Show KiCad libraries. Project libraries always stay visible." ) );

    auto addClass = [&]( const std::string& aId, const wxString& aLabel )
    {
        auto* box = new wxCheckBox( this, wxID_ANY, aLabel );
        box->SetWindowVariant( wxWINDOW_VARIANT_SMALL );
        box->SetValue( true );
        assembly->Add( box, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, gap );
        m_assembly[aId] = box;
        box->Bind( wxEVT_CHECKBOX, [aChanged]( wxCommandEvent& ) { aChanged(); } );
    };

    addClass( "basic", _( "Basic" ) );
    addClass( "preferred", _( "Preferred" ) );
    addClass( "extended", _( "Extended" ) );

    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize,
                                  wxST_NO_AUTORESIZE | wxST_ELLIPSIZE_END );
    m_summary->SetWindowVariant( wxWINDOW_VARIANT_SMALL );
    m_summary->SetMinSize( wxSize( 1, -1 ) );
    sources->Add( m_summary, 0, wxALIGN_CENTER_VERTICAL );

    layout->Add( sources, 0, wxEXPAND | wxBOTTOM, FromDIP( 3 ) );
    layout->Add( assembly, 0, wxEXPAND );
    SetSizer( layout );
    Sync();

    // Only the layout changes. Keep the current search, checks and preview intact.
    auto showRows = [this, toggle, layout, assembly]( bool aExpanded )
    {
        toggle->SetLabel( wxString( aExpanded ? wxS( "\u25be " ) : wxS( "\u25b8 " ) ) + _( "Filters" ) );
        toggle->SetToolTip( aExpanded ? _( "Hide filters" ) : _( "Show filters" ) );
        toggle->SetName( toggle->GetToolTipText() );

        for( const auto& [id, box] : m_sources )
            box->Show( aExpanded );

        layout->Show( assembly, aExpanded );
        m_summary->Show( !aExpanded );
    };

    bool expanded = true;

    if( wxConfigBase* config = wxConfigBase::Get() )
        config->Read( wxS( "JunctionChooserFiltersExpanded" ), &expanded, true );

    showRows( expanded );
    toggle->Bind( wxEVT_BUTTON, [this, showRows]( wxCommandEvent& )
    {
        bool expand = m_summary->IsShown();
        showRows( expand );
        fitRows();

        if( wxConfigBase* config = wxConfigBase::Get() )
            config->Write( wxS( "JunctionChooserFiltersExpanded" ), expand );
    } );
    Bind( wxEVT_SIZE, [this]( wxSizeEvent& aEvent )
    {
        fitRows();
        aEvent.Skip();
    } );
}


void VENDOR_SEARCH_FILTERS::fitRows()
{
    // A narrow splitter can wrap the controls. Return unused height to the tree.
    Layout();
    const int height = GetSizer()->GetMinSize().y;

    if( height != GetMinSize().y )
    {
        SetMinSize( wxSize( -1, height ) );
        CallAfter( [this]() { GetParent()->Layout(); } );
    }
}


void VENDOR_SEARCH_FILTERS::Sync()
{
    const auto& hidden = COLLAB_VENDOR_PARTS::HiddenSources();
    int         vendors = 0;
    int         classes = 0;

    for( const auto& [id, box] : m_sources )
    {
        box->SetValue( !hidden.contains( id ) );

        if( id != "kicad" && box->IsChecked() )
            ++vendors;
    }

    for( const auto& [id, box] : m_assembly )
    {
        if( box->IsChecked() )
            ++classes;
    }

    // Keep one distributor and one class selected. Hiding LCSC preserves the class selection.
    for( const auto& [id, box] : m_sources )
        box->Enable( id == "kicad" || vendors > 1 || !box->IsChecked() );

    for( const auto& [id, box] : m_assembly )
        box->Enable( !hidden.contains( "lcsc" ) && ( classes > 1 || !box->IsChecked() ) );

    wxArrayString sources, assembly;

    for( const char* id : { "kicad", "lcsc", "digikey", "mouser", "farnell" } )
    {
        if( m_sources.at( id )->IsChecked() )
            sources.Add( m_sources.at( id )->GetLabel() );
    }

    wxString summary = wxJoin( sources, ',' );

    if( !hidden.contains( "lcsc" ) && classes < (int) m_assembly.size() )
    {
        for( const char* id : { "basic", "preferred", "extended" } )
        {
            if( m_assembly.at( id )->IsChecked() )
                assembly.Add( m_assembly.at( id )->GetLabel() );
        }

        summary << wxS( " \u00b7 " ) << wxJoin( assembly, ',' );
    }

    summary.Replace( wxS( "," ), wxS( ", " ) );
    m_summary->SetLabel( summary );
    m_summary->SetToolTip( summary );
}


void VENDOR_SEARCH_FILTERS::Search( const wxString& aQuery,
                                   std::function<void( const nlohmann::json&, bool )> aUpdate )
{
    std::set<std::string> classes;

    for( const auto& [id, box] : m_assembly )
    {
        if( box->IsChecked() )
            classes.insert( id );
    }

    m_search.Search( m_serverUrl, m_token, aQuery, classes, std::move( aUpdate ) );
}
