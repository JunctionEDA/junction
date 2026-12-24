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

#include "dialog_main_paths.h"

#include <algorithm>
#include <wx/button.h>
#include <cmath>
#include <map>

#include <board.h>
#include <layer_ids.h>
#include <pcb_edit_frame.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/listctrl.h>
#include <wx/sizer.h>
#include <wx/textctrl.h>

#include "analysis_job.h"

using namespace ANALYSIS;

namespace
{

struct MAIN_PATH_SETTINGS
{
    int      mode = 0;
    int      minPads = 3;
    double   maxMm = 0;
    wxString nets;
    bool     show = true, pins = false, hideRats = true;
} s_mp;


wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}


wxString num( double v )
{
    return wxString::Format( wxS( "%g" ), std::round( v * 100 ) / 100 );
}


wxString joined( const std::vector<std::string>& v, size_t aMax = 12 )
{
    wxString s;

    for( size_t i = 0; i < v.size() && i < aMax; i++ )
        s += ( i ? wxS( ", " ) : wxString() ) + u8( v[i] );

    if( v.size() > aMax )
        s += wxString::Format( wxS( " (+%d)" ), (int) ( v.size() - aMax ) );

    return s;
}

const KIGFX::COLOR4D LINK( 70 / 255.0, 150 / 255.0, 245 / 255.0, 0.8 );
const KIGFX::COLOR4D LINK_SEL( 120 / 255.0, 200 / 255.0, 255 / 255.0, 1.0 );
const KIGFX::COLOR4D FAR_( 230 / 255.0, 70 / 255.0, 60 / 255.0, 0.85 );
const KIGFX::COLOR4D PINLINE( 160 / 255.0, 170 / 255.0, 190 / 255.0, 0.7 );
const KIGFX::COLOR4D RAIL( 240 / 255.0, 160 / 255.0, 40 / 255.0, 0.85 );

} // namespace


DIALOG_MAIN_PATHS::DIALOG_MAIN_PATHS( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_BOARD_ANALYSIS( aFrame, _( "Main Path View" ), false )
{
    wxStaticBoxSizer* sb = box( m_left, m_leftSizer, _( "Show" ) );
    m_mode = choiceRow( m_left, sb, _( "Paths:" ) );
    m_mode->Append( _( "Main paths (signals between devices)" ) );
    m_mode->Append( _( "Power paths (the rails and what they feed)" ) );
    m_mode->SetSelection( s_mp.mode );
    m_minPads = textRow( m_left, sb, _( "Device: pads at least:" ), wxString::Format( wxS( "%d" ), s_mp.minPads ),
                         _( "A footprint with this many connected pads or more is a main device; smaller ones fold away" ) );
    m_maxMm = textRow( m_left, sb, _( "Flag devices further apart than (mm):" ), s_mp.maxMm > 0 ? num( s_mp.maxMm ) : wxString(),
                       _( "Empty: no limit" ) );
    m_nets = textRow( m_left, sb, _( "Only nets:" ), s_mp.nets, _( "Net names, comma separated; empty for every net" ) );

    m_showOnBoard = new wxCheckBox( m_left, wxID_ANY, _( "Show on the board" ) );
    m_showOnBoard->SetValue( s_mp.show );
    m_leftSizer->Add( m_showOnBoard, 0, wxALL, 4 );
    m_pins = new wxCheckBox( m_left, wxID_ANY, _( "Also draw each pin-to-pin line" ) );
    m_pins->SetValue( s_mp.pins );
    m_leftSizer->Add( m_pins, 0, wxALL, 4 );
    m_hideRats = new wxCheckBox( m_left, wxID_ANY, _( "Hide the ratsnest while this is open" ) );
    m_hideRats->SetValue( s_mp.hideRats );
    m_leftSizer->Add( m_hideRats, 0, wxALL, 4 );

    note( m_left, m_leftSizer,
          _( "Small two-pad parts (resistors, capacitors, inductors, ferrites, diodes) fold away: a connection through "
             "a series resistor is drawn from device to device. Each pair of devices is one line, as thick as the "
             "connections between them, so the picture shows which devices belong next to each other. Power paths draw "
             "each supply rail and the devices it feeds; ground is left out." ) );

    m_links = list( m_right, m_rightSizer, _( "Device pairs" ),
                    { _( "Device" ), _( "Device" ), _( "Connections" ), _( "Apart (mm)" ), _( "Nets" ) }, 260 );
    m_links->SetColumnWidth( 0, FromDIP( 90 ) );
    m_links->SetColumnWidth( 1, FromDIP( 90 ) );
    m_links->SetColumnWidth( 4, FromDIP( 420 ) );
    m_rails = list( m_right, m_rightSizer, _( "Supply rails (power paths)" ), { _( "Rail" ), _( "Devices" ), _( "Pads" ) }, 120 );
    m_rails->SetColumnWidth( 1, FromDIP( 480 ) );

    m_runButton->SetLabel( _( "Refresh" ) );

    m_mode->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { run(); } );
    m_showOnBoard->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_mp.show = m_showOnBoard->GetValue(); restyle(); } );
    m_pins->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_mp.pins = m_pins->GetValue(); restyle(); } );
    m_hideRats->Bind( wxEVT_CHECKBOX, [this]( wxCommandEvent& ) { s_mp.hideRats = m_hideRats->GetValue(); hideRatsnest( s_mp.hideRats ); } );

    for( wxTextCtrl* t : { m_minPads, m_maxMm, m_nets } )
        t->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { run(); } );

    m_links->Bind( wxEVT_LIST_ITEM_SELECTED,
                   [this]( wxListEvent& e )
                   {
                       m_selLink = e.GetIndex();
                       m_selRail = -1;

                       if( m_selLink >= 0 && m_selLink < (long) m_res.links.size() )
                       {
                           const MAIN_PATH_LINK& L = m_res.links[m_selLink];
                           focusOn( ( L.ax + L.bx ) / 2, ( L.ay + L.by ) / 2 );
                       }

                       restyle();
                   } );
    m_rails->Bind( wxEVT_LIST_ITEM_SELECTED,
                   [this]( wxListEvent& e )
                   {
                       m_selRail = e.GetIndex();
                       m_selLink = -1;
                       restyle();
                   } );

    m_ratsWasVisible = m_frame->GetBoard()->IsElementVisible( LAYER_RATSNEST );
    hideRatsnest( s_mp.hideRats );

    SetSize( FromDIP( wxSize( 1060, 680 ) ) );
    CallAfter( [this]() { run(); } );
}


DIALOG_MAIN_PATHS::~DIALOG_MAIN_PATHS()
{
    hideRatsnest( false );
}


void DIALOG_MAIN_PATHS::hideRatsnest( bool aHide )
{
    if( aHide && !m_ratsHidden && m_ratsWasVisible )
    {
        m_frame->SetElementVisibility( LAYER_RATSNEST, false );
        m_ratsHidden = true;
    }
    else if( !aHide && m_ratsHidden )
    {
        m_frame->SetElementVisibility( LAYER_RATSNEST, true );
        m_ratsHidden = false;
    }

    refreshCanvas();
}


std::function<void()> DIALOG_MAIN_PATHS::prepareRun( wxString& aError )
{
    s_mp.mode = std::max( 0, m_mode->GetSelection() );
    s_mp.minPads = std::max( 2, (int) numOf( m_minPads, 3 ) );
    s_mp.maxMm = std::max( 0.0, numOf( m_maxMm, 0 ) );
    s_mp.nets = m_nets->GetValue();

    m_opts = MAIN_PATH_OPTIONS();
    m_opts.mode = s_mp.mode == 1 ? "power" : "main";
    m_opts.minPads = s_mp.minPads;
    m_opts.maxMm = s_mp.maxMm;

    for( wxString n : wxSplit( s_mp.nets, ',' ) )
    {
        n.Trim().Trim( false );

        if( !n.IsEmpty() )
            m_opts.nets.push_back( n.ToStdString( wxConvUTF8 ) );
    }

    // quick (a graph over the pads): done here on the main thread, where the board is safe to read
    try
    {
        m_res = MainPaths( m_frame->GetBoard(), m_opts );
    }
    catch( const ANALYSIS_ERROR& e )
    {
        aError = wxString::FromUTF8( e.what() );
        return nullptr;
    }

    return []() {};
}


void DIALOG_MAIN_PATHS::showResult()
{
    m_links->DeleteAllItems();
    m_rails->DeleteAllItems();
    m_selLink = m_selRail = -1;

    int far_ = 0;

    for( const MAIN_PATH_LINK& L : m_res.links )
    {
        long i = m_links->InsertItem( m_links->GetItemCount(), u8( L.a ) );
        m_links->SetItem( i, 1, u8( L.b ) );
        m_links->SetItem( i, 2, wxString::Format( wxS( "%d" ), L.count ) );
        m_links->SetItem( i, 3, num( L.mm ) );
        m_links->SetItem( i, 4, joined( L.nets ) );

        if( L.far_ )
        {
            far_++;
            m_links->SetItemTextColour( i, FAR_.Darkened( 0.2 ).ToColour() );
        }
    }

    for( const MAIN_PATH_RESULT::RAIL& R : m_res.rails )
    {
        long i = m_rails->InsertItem( m_rails->GetItemCount(), u8( R.net ) );
        m_rails->SetItem( i, 1, joined( R.devices, 20 ) );
        m_rails->SetItem( i, 2, wxString::Format( wxS( "%d" ), R.pads ) );
    }

    wxString html = wxString::Format( _( "<b>%d main device(s)</b>, %d small part(s) folded away. " ),
                                      (int) m_res.devices.size(), m_res.folded );

    if( m_opts.mode == "power" )
    {
        int shared = 0;

        for( const MAIN_PATH_RESULT::RAIL& r : m_res.rails )
            shared += r.devices.size() > 1 ? 1 : 0;

        html += wxString::Format( _( "%d supply rail(s), %d of them feed more than one device." ), (int) m_res.rails.size(),
                                  shared );
    }
    else
        html += wxString::Format( _( "%d device pair(s) are connected, %d connection(s) in all." ), (int) m_res.links.size(),
                                  (int) m_res.lines.size() );

    if( far_ )
        html += wxString::Format( _( "<br><font color='#cc3333'>%d pair(s) stand further apart than %s mm.</font>" ), far_,
                                  num( m_opts.maxMm ) );

    if( !m_res.links.empty() && m_opts.mode == "main" )
    {
        const MAIN_PATH_LINK& L = m_res.links.front();
        html += wxString::Format( _( "<br>The busiest pair: %s and %s, %d connections, %s mm apart." ), u8( L.a ), u8( L.b ),
                                  L.count, num( L.mm ) );
    }

    setSummary( html );
    restyle();
}


void DIALOG_MAIN_PATHS::restyle()
{
    std::vector<ANALYSIS_OVERLAY::PIN> pins;
    std::vector<ANALYSIS_OVERLAY::SEG> segs;
    std::map<std::string, std::pair<double, double>> centres;

    if( m_pins->GetValue() )
    {
        for( const MAIN_PATH_LINE& l : m_res.lines )
            segs.push_back( { l.x1, l.y1, l.x2, l.y2, 0.06, PINLINE } );
    }

    for( size_t i = 0; i < m_res.links.size(); i++ )
    {
        const MAIN_PATH_LINK& L = m_res.links[i];
        const bool            sel = (long) i == m_selLink;
        const double          w = std::min( 1.6, 0.12 + 0.07 * L.count );
        KIGFX::COLOR4D        c = sel ? LINK_SEL : L.far_ ? FAR_ : m_opts.mode == "power" ? RAIL : LINK;

        // a selected rail lights only the pairs it feeds
        if( m_selRail >= 0 && m_selRail < (long) m_res.rails.size() )
        {
            const auto& devs = m_res.rails[m_selRail].devices;
            bool        on = std::find( devs.begin(), devs.end(), L.a ) != devs.end()
                      && std::find( devs.begin(), devs.end(), L.b ) != devs.end();
            c = on ? LINK_SEL : c.WithAlpha( 0.2 );
        }

        segs.push_back( { L.ax, L.ay, L.bx, L.by, sel ? w + 0.2 : w, c } );
        centres[L.a] = { L.ax, L.ay };
        centres[L.b] = { L.bx, L.by };
    }

    for( const auto& [ref, at] : centres )
        pins.push_back( { at.first, at.second, 0.9, 0.15, m_opts.mode == "power" ? RAIL : LINK, false } );

    setPins( std::move( pins ), std::move( segs ) );
}
