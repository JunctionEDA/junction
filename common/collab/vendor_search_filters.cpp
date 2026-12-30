// This file is part of Junction, a KiCad fork. SPDX-License-Identifier: GPL-3.0-or-later

#include <collab/vendor_search_filters.h>
#include <wx/checkbox.h>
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
    auto* filtersLabel = new wxStaticText( this, wxID_ANY, _( "Filters" ) );
    auto* lcscLabel = new wxStaticText( this, wxID_ANY, wxS( "LCSC" ) );
    const int gap = FromDIP( 8 );

    filtersLabel->SetWindowVariant( wxWINDOW_VARIANT_SMALL );
    lcscLabel->SetWindowVariant( wxWINDOW_VARIANT_SMALL );
    const int labelWidth = std::max( filtersLabel->GetBestSize().x, lcscLabel->GetBestSize().x );
    filtersLabel->SetMinSize( wxSize( labelWidth, -1 ) );
    lcscLabel->SetMinSize( wxSize( labelWidth, -1 ) );
    sources->Add( filtersLabel, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, gap );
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

    layout->Add( sources, 0, wxEXPAND | wxBOTTOM, FromDIP( 3 ) );
    layout->Add( assembly, 0, wxEXPAND );
    SetSizer( layout );
    Sync();

    // A splitter may give the filters less than one full row. Ask the tree for
    // extra height when a row wraps, and give it back when the pane widens.
    Bind( wxEVT_SIZE, [this]( wxSizeEvent& aEvent )
    {
        Layout();
        const int height = GetSizer()->GetMinSize().y;

        if( height != GetMinSize().y )
        {
            SetMinSize( wxSize( -1, height ) );
            CallAfter( [this]() { GetParent()->Layout(); } );
        }

        aEvent.Skip();
    } );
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
