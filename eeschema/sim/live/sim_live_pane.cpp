/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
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

#include "sim_live_pane.h"

#include <algorithm>
#include <cmath>
#include <limits>

#include <bitmaps.h>
#include <frame_type.h>
#include <kiway.h>
#include <netlist_exporters/netlist_exporter_spice.h>
#include <analysis/net_states.h>
#include <sch_edit_frame.h>
#include <sch_label.h>
#include <sch_line.h>
#include <sch_symbol.h>
#include <sch_text.h>
#include <sch_textbox.h>
#include <tool/tool_manager.h>
#include <tools/sch_selection_tool.h>
#include <sim/sim_plot_colors.h>
#include <sim/sim_plot_tab.h>
#include <sim/spice_value.h>
#include <string_utils.h>
#include <widgets/ui_common.h>

#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/dcmemory.h>
#include <wx/imaglist.h>
#include <wx/listctrl.h>
#include <wx/menu.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/slider.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>


namespace
{

struct FIELD_DEF
{
    wxString label;
    wxString def;
    wxString hint;
};


std::vector<FIELD_DEF> fieldsFor( int aAnalysis )
{
    switch( aAnalysis )
    {
    case 2: // DC
        return { { _( "Source" ), wxS( "V1" ), wxEmptyString },
                 { _( "Start" ), wxS( "0" ), wxEmptyString },
                 { _( "Stop" ), wxS( "5" ), wxEmptyString },
                 { _( "Step" ), wxS( "0.1" ), wxEmptyString } };
    case 3: // AC
        return { { _( "Start freq." ), wxS( "1" ), wxEmptyString },
                 { _( "Stop freq." ), wxS( "1Meg" ), wxEmptyString },
                 { _( "Points/decade" ), wxS( "10" ), wxEmptyString } };
    case 4: // TRAN
        return { { _( "Stop time" ), wxS( "10m" ), wxEmptyString }, { _( "Time step" ), wxEmptyString, _( "auto" ) } };
    case 5: // NOISE
        return { { _( "Output net" ), wxEmptyString, _( "/out" ) },
                 { _( "Source" ), wxS( "V1" ), wxEmptyString },
                 { _( "Start freq." ), wxS( "1" ), wxEmptyString },
                 { _( "Stop freq." ), wxS( "1Meg" ), wxEmptyString },
                 { _( "Points/decade" ), wxS( "10" ), wxEmptyString } };
    default: return {};
    }
}


/// The first ".tran <step> <stop>" in the schematic's text, as { stop, step }; empty without one.
std::vector<wxString> directiveTran( SCHEMATIC& aSch )
{
    for( const SCH_SHEET_PATH& sheet : aSch.Hierarchy() )
    {
        if( !sheet.LastScreen() )
            continue;

        for( SCH_ITEM* item : sheet.LastScreen()->Items() )
        {
            wxString text;

            if( item->Type() == SCH_TEXT_T )
                text = static_cast<SCH_TEXT*>( item )->GetText();
            else if( item->Type() == SCH_TEXTBOX_T )
                text = static_cast<SCH_TEXTBOX*>( item )->GetText();
            else
                continue;

            for( wxString line : wxSplit( text, '\n' ) )
            {
                wxArrayString tok = wxSplit( line.Trim( false ).Trim(), ' ' );
                tok.erase( std::remove( tok.begin(), tok.end(), wxString() ), tok.end() );

                if( tok.size() >= 3 && tok[0].Lower() == wxS( ".tran" ) )
                    return { tok[2], tok[1] };
            }
        }
    }

    return {};
}


constexpr int MAX_FIELDS = 5;
constexpr int MAX_AUTO_PROBES = 6;
constexpr int SWATCH = 16;


/// The trace palette is shared with the classic window and empty until one of them fills it, and an empty
/// palette hands out black: fill it before the first probe picks a colour.
void ensurePlotColours()
{
    SIM_PLOT_COLORS colours;

    if( colours.GetPlotColor( SIM_PLOT_COLORS::COLOR_SET::TRACE ) == wxColour( 0, 0, 0 ) )
        SIM_PLOT_COLORS::FillDefaultColorList( wxSystemSettings::GetAppearance().IsDark() );
}


wxBitmap makeSwatch( const wxColour& aColour )
{
    wxBitmap   bmp( SWATCH, SWATCH );
    wxMemoryDC dc( bmp );

    dc.SetBackground( wxBrush( wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW ) ) );
    dc.Clear();
    dc.SetPen( wxPen( aColour ) );
    dc.SetBrush( wxBrush( aColour ) );
    dc.DrawRectangle( 3, 6, SWATCH - 6, 4 );
    dc.SelectObject( wxNullBitmap );

    return bmp;
}

} // namespace


SIM_LIVE_PANE::SIM_LIVE_PANE( SCH_EDIT_FRAME* aFrame ) :
        wxPanel( aFrame, wxID_ANY ),
        m_frame( aFrame ),
        m_timer( this )
{
    wxBoxSizer* mainSizer = new wxBoxSizer( wxHORIZONTAL );

    buildAnalysisStrip( mainSizer );
    mainSizer->Add( new wxPanel( this, wxID_ANY, wxDefaultPosition, wxSize( 1, -1 ) ), 0, wxEXPAND );
    buildPlotArea( mainSizer );
    buildProbeList( mainSizer );

    SetSizer( mainSizer );

    Bind( wxEVT_TIMER, &SIM_LIVE_PANE::onTimer, this, m_timer.GetId() );

    onAnalysisChanged();
}


SIM_LIVE_PANE::~SIM_LIVE_PANE()
{
    m_timer.Stop();

    if( m_engine )
        m_engine->Stop();

    delete m_images;
}


SIM_LIVE_ENGINE& SIM_LIVE_PANE::Engine()
{
    if( !m_engine )
        m_engine = std::make_unique<SIM_LIVE_ENGINE>( m_frame );

    return *m_engine;
}


void SIM_LIVE_PANE::buildAnalysisStrip( wxBoxSizer* aSizer )
{
    wxBoxSizer* strip = new wxBoxSizer( wxVERTICAL );

    wxArrayString choices;
    choices.Add( _( "From schematic directive" ) );
    choices.Add( _( "Operating point" ) );
    choices.Add( _( "DC sweep" ) );
    choices.Add( _( "AC" ) );
    choices.Add( _( "Transient" ) );
    choices.Add( _( "Noise" ) );

    m_analysis = new wxChoice( this, wxID_ANY, wxDefaultPosition, wxDefaultSize, choices );
    m_analysis->SetSelection( AN_TRAN );
    m_analysis->SetToolTip( _( "The analysis to run" ) );
    strip->Add( m_analysis, 0, wxEXPAND | wxALL, FromDIP( 4 ) );

    m_fieldsSizer = new wxFlexGridSizer( 2, FromDIP( 4 ), FromDIP( 8 ) );
    m_fieldsSizer->AddGrowableCol( 1 );

    wxFont mono = KIUI::GetMonospacedUIFont();

    for( int i = 0; i < MAX_FIELDS; ++i )
    {
        wxStaticText* label = new wxStaticText( this, wxID_ANY, wxEmptyString );
        wxTextCtrl*   ctrl = new wxTextCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition,
                                             wxSize( FromDIP( 80 ), -1 ), wxTE_PROCESS_ENTER );
        ctrl->SetFont( mono );
        ctrl->Bind( wxEVT_TEXT_ENTER,
                    [this]( wxCommandEvent& )
                    {
                        RunAnalysis();
                    } );

        m_fieldsSizer->Add( label, 0, wxALIGN_CENTER_VERTICAL );
        m_fieldsSizer->Add( ctrl, 1, wxEXPAND );
        m_fieldLabels.push_back( label );
        m_fieldCtrls.push_back( ctrl );
    }

    strip->Add( m_fieldsSizer, 0, wxEXPAND | wxLEFT | wxRIGHT, FromDIP( 4 ) );

    m_estimate = new wxCheckBox( this, wxID_ANY, _( "Estimate missing models" ) );
    m_estimate->SetValue( true );
    m_estimate->SetToolTip( _( "Build a model from the datasheet or typical values for parts "
                               "that have none. Estimated parts are outlined with a dashed line "
                               "and their values start with ~." ) );
    strip->Add( m_estimate, 0, wxALL, FromDIP( 4 ) );

    wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );

    m_stopButton = new wxButton( this, wxID_ANY, _( "Stop" ) );
    m_stopButton->SetBitmap( KiBitmapBundle( BITMAPS::sim_stop ) );
    m_stopButton->Enable( false );
    m_stopButton->Bind( wxEVT_BUTTON,
                        [this]( wxCommandEvent& )
                        {
                            StopAnalysis();
                        } );

    m_runButton = new wxButton( this, wxID_ANY, _( "Run" ) );
    m_runButton->SetBitmap( KiBitmapBundle( BITMAPS::sim_run ) );
    m_runButton->SetDefault();
    m_runButton->Bind( wxEVT_BUTTON,
                       [this]( wxCommandEvent& )
                       {
                           RunAnalysis();
                       } );

    // The one primary button is the rightmost, as in KiCad's dialogs.
    buttons->AddStretchSpacer();
    buttons->Add( m_stopButton, 0, wxRIGHT, FromDIP( 4 ) );
    buttons->Add( m_runButton, 0 );
    strip->Add( buttons, 0, wxEXPAND | wxALL, FromDIP( 4 ) );

    m_status = new wxStaticText( this, wxID_ANY, wxEmptyString );
    m_status->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    strip->Add( m_status, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, FromDIP( 4 ) );

    m_analysis->Bind( wxEVT_CHOICE,
                      [this]( wxCommandEvent& )
                      {
                          onAnalysisChanged();
                      } );

    aSizer->Add( strip, 0, wxEXPAND );
}


void SIM_LIVE_PANE::buildPlotArea( wxBoxSizer* aSizer )
{
    wxBoxSizer* column = new wxBoxSizer( wxVERTICAL );

    m_plotHolder = new wxPanel( this, wxID_ANY );
    m_plotHolder->SetMinSize( wxSize( -1, FromDIP( 180 ) ) ); // room for a readable plot
    m_plotSizer = new wxBoxSizer( wxVERTICAL );

    m_plotPlaceholder = new wxStaticText( m_plotHolder, wxID_ANY,
                                          _( "Run an analysis, then hover the schematic to read "
                                             "values. Click a wire to plot its voltage, a pin for "
                                             "its current, a part for its power, Alt- or "
                                             "Shift-click a wire for the current in that segment." ),
                                          wxDefaultPosition, wxDefaultSize, wxALIGN_CENTER_HORIZONTAL );
    m_plotPlaceholder->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    m_plotSizer->AddStretchSpacer();
    m_plotSizer->Add( m_plotPlaceholder, 0, wxEXPAND | wxALL, FromDIP( 16 ) );
    m_plotSizer->AddStretchSpacer();
    m_plotHolder->SetSizer( m_plotSizer );

    column->Add( m_plotHolder, 1, wxEXPAND );

    wxBoxSizer* scrub = new wxBoxSizer( wxHORIZONTAL );

    m_scrubber = new wxSlider( this, wxID_ANY, 0, 0, 1 );
    m_scrubber->SetToolTip( _( "Move the cursor; the schematic shows the values at it" ) );
    m_scrubber->Enable( false );
    m_scrubber->Bind( wxEVT_SLIDER,
                      [this]( wxCommandEvent& )
                      {
                          setCursorIndex( m_scrubber->GetValue(), true );
                      } );

    m_cursorText = new wxStaticText( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxSize( FromDIP( 110 ), -1 ) );
    m_cursorText->SetFont( KIUI::GetMonospacedUIFont() );

    scrub->Add( m_scrubber, 1, wxEXPAND | wxRIGHT, FromDIP( 4 ) );
    scrub->Add( m_cursorText, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, FromDIP( 4 ) );
    column->Add( scrub, 0, wxEXPAND | wxTOP | wxBOTTOM, FromDIP( 2 ) );

    aSizer->Add( column, 1, wxEXPAND );
}


void SIM_LIVE_PANE::buildProbeList( wxBoxSizer* aSizer )
{
    m_probeList = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 260 ), -1 ),
                                  wxLC_REPORT | wxLC_SINGLE_SEL | wxBORDER_NONE );

    m_probeList->AppendColumn( _( "Probe" ), wxLIST_FORMAT_LEFT, FromDIP( 130 ) );
    m_probeList->AppendColumn( _( "Value" ), wxLIST_FORMAT_RIGHT, FromDIP( 90 ) );
    m_probeList->AppendColumn( wxEmptyString, wxLIST_FORMAT_CENTER, FromDIP( 28 ) );
    m_probeList->SetFont( KIUI::GetMonospacedUIFont() );

    m_images = new wxImageList( SWATCH, SWATCH, false );
    m_trashImage = m_images->Add( KiBitmapBundle( BITMAPS::small_trash ).GetBitmap( wxSize( SWATCH, SWATCH ) ) );
    m_probeList->SetImageList( m_images, wxIMAGE_LIST_SMALL );

    m_probeList->Bind( wxEVT_LEFT_DOWN, &SIM_LIVE_PANE::onProbeListClick, this );

    // Say where an estimated part's numbers come from; they are never presented as exact.
    m_probeList->Bind(
            wxEVT_MOTION,
            [this]( wxMouseEvent& aEvent )
            {
                int      flags = 0;
                long     column = -1;
                long     row = m_probeList->HitTest( aEvent.GetPosition(), flags, &column );
                wxString tip;

                if( row >= 0 && row < (long) m_probes.size() && column == 2 )
                {
                    tip = _( "Remove this probe" );
                }
                else if( row >= 0 && row < (long) m_probes.size() && m_engine && !m_probes[row].ref.IsEmpty() )
                {
                    wxString source;

                    if( m_engine->IsEstimated( m_probes[row].ref, &source ) )
                        tip = wxString::Format( _( "%s: model estimated from %s" ), m_probes[row].ref, source );
                }

                if( m_probeList->GetToolTipText() != tip )
                    m_probeList->SetToolTip( tip );

                aEvent.Skip();
            } );

    m_probeList->Bind( wxEVT_LIST_KEY_DOWN,
                       [this]( wxListEvent& aEvent )
                       {
                           int key = aEvent.GetKeyCode();

                           if( key == WXK_DELETE || key == WXK_BACK )
                               removeProbe( m_probeList->GetNextItem( -1, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED ) );
                       } );

    m_probeList->Bind( wxEVT_LIST_ITEM_RIGHT_CLICK,
                       [this]( wxListEvent& aEvent )
                       {
                           long   row = aEvent.GetIndex();
                           wxMenu menu;
                           menu.Append( wxID_REMOVE, _( "Remove Probe" ) );
                           menu.Append( wxID_CLEAR, _( "Remove All Probes" ) );

                           int id = GetPopupMenuSelectionFromUser( menu );

                           if( id == wxID_REMOVE )
                           {
                               removeProbe( row );
                           }
                           else if( id == wxID_CLEAR )
                           {
                               while( !m_probes.empty() )
                                   removeProbe( 0 );
                           }
                       } );

    // Under the probes: the possible states of the selected probe's net (common/analysis/net_states)
    m_statesTitle = new wxStaticText( this, wxID_ANY, wxEmptyString );
    m_statesTitle->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    m_stateList = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 260 ), FromDIP( 120 ) ),
                                  wxLC_REPORT | wxLC_SINGLE_SEL | wxBORDER_NONE );
    m_stateList->AppendColumn( _( "State" ), wxLIST_FORMAT_LEFT, FromDIP( 130 ) );
    m_stateList->AppendColumn( _( "Voltage" ), wxLIST_FORMAT_RIGHT, FromDIP( 70 ) );
    m_stateList->AppendColumn( _( "Reads" ), wxLIST_FORMAT_LEFT, FromDIP( 60 ) );
    m_stateList->SetFont( KIUI::GetMonospacedUIFont() );

    m_stateList->Bind( wxEVT_MOTION,
                       [this]( wxMouseEvent& aEvent )
                       {
                           int      flags = 0;
                           long     row = m_stateList->HitTest( aEvent.GetPosition(), flags );
                           wxString tip;

                           if( row >= 0 && row < (long) m_stateDetails.size() )
                               tip = m_stateDetails[row];

                           if( m_stateList->GetToolTipText() != tip )
                               m_stateList->SetToolTip( tip );

                           aEvent.Skip();
                       } );

    m_probeList->Bind( wxEVT_LIST_ITEM_SELECTED,
                       [this]( wxListEvent& aEvent )
                       {
                           m_statesRow = aEvent.GetIndex();
                           refreshStates();
                       } );

    m_statesTitle->Hide();
    m_stateList->Hide();

    wxBoxSizer* column = new wxBoxSizer( wxVERTICAL );
    column->Add( m_probeList, 1, wxEXPAND );
    column->Add( m_statesTitle, 0, wxEXPAND | wxLEFT | wxTOP, FromDIP( 4 ) );
    column->Add( m_stateList, 0, wxEXPAND );

    aSizer->Add( new wxPanel( this, wxID_ANY, wxDefaultPosition, wxSize( 1, -1 ) ), 0, wxEXPAND );
    aSizer->Add( column, 0, wxEXPAND );
}


void SIM_LIVE_PANE::refreshStates()
{
    if( !m_stateList )
        return;

    bool show = m_statesRow >= 0 && m_statesRow < (long) m_probes.size()
                && !m_probes[m_statesRow].net.IsEmpty();

    m_stateList->DeleteAllItems();
    m_stateDetails.clear();

    if( show )
    {
        const PROBE&                    probe = m_probes[m_statesRow];
        wxString                        note;
        std::vector<SIM_LIVE_NET_STATE> states = Engine().NetStates( probe.net, m_cursorIndex, &note );

        m_statesTitle->SetLabel( states.empty() ? ( note.IsEmpty() ? _( "No possible states known" ) : note )
                                                : wxString::Format( _( "Possible states of %s" ),
                                                                    UnescapeString( probe.net ) ) );

        for( const SIM_LIVE_NET_STATE& st : states )
        {
            long row = m_stateList->InsertItem( m_stateList->GetItemCount(),
                                                st.name + ( st.now ? _( " (now)" ) : wxString() ) );
            m_stateList->SetItem( row, 1, st.value );
            m_stateList->SetItem( row, 2, st.reads );

            if( st.now )
            {
                wxFont bold = m_stateList->GetFont();
                bold.SetWeight( wxFONTWEIGHT_BOLD );
                m_stateList->SetItemFont( row, bold );
            }

            m_stateDetails.push_back( st.name + wxS( "\n" ) + st.detail );
        }

        if( !states.empty() && !note.IsEmpty() )
            m_statesTitle->SetToolTip( note );
    }

    if( m_statesTitle->IsShown() != show || m_stateList->IsShown() != show )
    {
        m_statesTitle->Show( show );
        m_stateList->Show( show );
        Layout();
    }
}


void SIM_LIVE_PANE::onAnalysisChanged()
{
    storeFields();

    int                    an = m_analysis->GetSelection();
    std::vector<FIELD_DEF> defs = fieldsFor( an );
    auto                   stored = m_fieldValues.find( an );
    // the schematic's own .tran is the transient default
    std::vector<wxString>  tran = an == AN_TRAN ? directiveTran( m_frame->Schematic() )
                                                : std::vector<wxString>();

    for( int i = 0; i < MAX_FIELDS; ++i )
    {
        bool show = i < (int) defs.size();

        m_fieldLabels[i]->Show( show );
        m_fieldCtrls[i]->Show( show );

        if( show )
        {
            m_fieldLabels[i]->SetLabel( defs[i].label );
            m_fieldCtrls[i]->SetHint( defs[i].hint );

            if( stored != m_fieldValues.end() && i < (int) stored->second.size() )
                m_fieldCtrls[i]->ChangeValue( stored->second[i] );
            else if( an == AN_TRAN && i < (int) tran.size() )
                m_fieldCtrls[i]->ChangeValue( tran[i] );
            else
                m_fieldCtrls[i]->ChangeValue( defs[i].def );
        }
    }

    m_lastAnalysis = an;
    Layout();
}


void SIM_LIVE_PANE::storeFields()
{
    if( m_lastAnalysis < 0 )
        return;

    std::vector<wxString>& values = m_fieldValues[m_lastAnalysis];
    values.clear();

    for( size_t i = 0; i < fieldsFor( m_lastAnalysis ).size(); ++i )
        values.push_back( m_fieldCtrls[i]->GetValue().Strip( wxString::both ) );
}


wxString SIM_LIVE_PANE::buildCommand( wxString* aError )
{
    storeFields();

    const std::vector<wxString>& f = m_fieldValues[m_analysis->GetSelection()];

    auto need = [&]( size_t aIdx ) -> bool
    {
        if( aIdx < f.size() && !f[aIdx].IsEmpty() )
            return true;

        *aError = wxString::Format( _( "Enter a value for '%s'." ), m_fieldLabels[aIdx]->GetLabel() );
        return false;
    };

    switch( m_analysis->GetSelection() )
    {
    case AN_SCHEMATIC: return wxEmptyString;

    case AN_OP: return wxS( ".op" );

    case AN_DC:
        if( !need( 0 ) || !need( 1 ) || !need( 2 ) || !need( 3 ) )
            return wxEmptyString;

        return wxString::Format( wxS( ".dc %s %s %s %s" ), f[0], f[1], f[2], f[3] );

    case AN_AC:
        if( !need( 0 ) || !need( 1 ) || !need( 2 ) )
            return wxEmptyString;

        return wxString::Format( wxS( ".ac dec %s %s %s" ), f[2], f[0], f[1] );

    case AN_TRAN:
    {
        if( !need( 0 ) )
            return wxEmptyString;

        wxString step = f.size() > 1 ? f[1] : wxString();

        if( step.IsEmpty() )
        {
            try
            {
                step = ( SPICE_VALUE( f[0] ) / SPICE_VALUE( 1000 ) ).ToSpiceString();
            }
            catch( ... )
            {
                *aError = _( "The stop time is not a number. Use a SPICE value such as 10m." );
                return wxEmptyString;
            }
        }

        return wxString::Format( wxS( ".tran %s %s" ), step, f[0] );
    }

    case AN_NOISE:
    {
        if( !need( 0 ) || !need( 1 ) || !need( 2 ) || !need( 3 ) || !need( 4 ) )
            return wxEmptyString;

        wxString out = f[0];
        NETLIST_EXPORTER_SPICE::ConvertToSpiceMarkup( &out );

        return wxString::Format( wxS( ".noise v(%s) %s dec %s %s %s" ), out, f[1], f[4], f[2], f[3] );
    }

    default: return wxEmptyString;
    }
}


void SIM_LIVE_PANE::setStatus( const wxString& aText, bool aError )
{
    m_status->SetForegroundColour( aError ? wxColour( 0xD2, 0x18, 0x1C )
                                          : wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    m_status->SetLabel( aText );
    m_status->Wrap( FromDIP( 200 ) );
    Layout();
}


void SIM_LIVE_PANE::RunAnalysis()
{
    wxString error;
    wxString command = buildCommand( &error );

    if( !error.IsEmpty() )
    {
        setStatus( error, true );
        return;
    }

    if( !Engine().Start( command, m_estimate->GetValue(), &error ) )
    {
        setStatus( error, true );
        return;
    }

    setStatus( _( "Running..." ) );
    m_runButton->Enable( false );
    m_stopButton->Enable( true );
    m_timer.Start( 100 );
}


void SIM_LIVE_PANE::StopAnalysis()
{
    if( m_engine )
        m_engine->Stop();
}


void SIM_LIVE_PANE::SchematicChanged()
{
    m_timer.Stop();

    if( m_engine )
    {
        m_engine->Stop();
        m_engine->Clear();
    }

    m_runButton->Enable( true );
    m_stopButton->Enable( false );
    setStatus( wxEmptyString );
    rebuildPlot();
    updateProbeValues();
}


void SIM_LIVE_PANE::onTimer( wxTimerEvent& aEvent )
{
    if( !m_engine || !m_engine->PollFinished() )
        return;

    m_timer.Stop();
    onRunFinished();
}


void SIM_LIVE_PANE::onRunFinished()
{
    m_runButton->Enable( true );
    m_stopButton->Enable( false );

    if( !m_engine->HasResults() )
    {
        setStatus( m_engine->GetLastError(), true );
        return;
    }

    int points = m_engine->GetPointCount();

    if( m_engine->GetSimType() == ST_OP )
    {
        setStatus( _( "Operating point. Hover the schematic for values." ) );
    }
    else
    {
        setStatus( wxString::Format( _( "%d points. Drag the cursor under the plot." ), points ) );
    }

    if( !m_engine->GetEstimates().empty() )
    {
        setStatus( m_status->GetLabel() + wxS( "\n" )
                   + wxString::Format( _( "%d parts use estimated models (~)." ),
                                       (int) m_engine->GetEstimates().size() ) );
    }

    // A noise run has no node voltages to probe: show its output spectrum.
    if( m_engine->GetSimType() == ST_NOISE )
    {
        PROBE probe;
        probe.kind = PROBE_VOLTAGE;
        probe.label = wxS( "onoise_spectrum" );
        probe.signal = wxS( "onoise_spectrum" );
        AddProbe( probe );
    }

    // nothing probed yet: plot what is selected, else the labelled nets, so the plot is never empty
    if( m_probes.empty() && m_engine->GetSimType() != ST_OP )
        addDefaultProbes();

    m_scrubber->SetRange( 0, std::max( 0, points - 1 ) );
    m_scrubber->Enable( points > 1 );

    rebuildPlot();

    int start = std::clamp( m_cursorIndex, 0, std::max( 0, points - 1 ) );
    setCursorIndex( points > 1 && m_cursorIndex == 0 ? points - 1 : start, false );

    if( m_onResults )
        m_onResults();
}


bool SIM_LIVE_PANE::isLogX() const
{
    if( !m_engine )
        return false;

    SIM_TYPE type = m_engine->GetSimType();
    return type == ST_AC || type == ST_NOISE;
}


double SIM_LIVE_PANE::toPlotX( double aX ) const
{
    // the plot's X is in the traces' scaled units (and log for AC): a trace converts exactly
    if( m_plotTab && !m_plotTab->GetTraces().empty() )
        return m_plotTab->GetTraces().begin()->second->x2s( aX );

    if( !isLogX() )
        return aX;

    // The log axis plots log10(x) normalised over the data's positive range.
    const std::vector<double>& xs = m_engine->GetXAxis();
    double                     lo = std::numeric_limits<double>::max(), hi = 0;

    for( double x : xs )
    {
        if( x > 0 )
        {
            lo = std::min( lo, x );
            hi = std::max( hi, x );
        }
    }

    if( !( hi > lo ) || aX <= 0 )
        return 0.0;

    return ( std::log10( aX ) - std::log10( lo ) ) / ( std::log10( hi ) - std::log10( lo ) );
}


int SIM_LIVE_PANE::nearestIndex( double aPlotX ) const
{
    if( !m_engine )
        return 0;

    const std::vector<double>& xs = m_engine->GetXAxis();
    int                        best = 0;
    double                     bestDist = std::numeric_limits<double>::max();

    for( size_t i = 0; i < xs.size(); ++i )
    {
        double d = std::abs( toPlotX( xs[i] ) - aPlotX );

        if( d < bestDist )
        {
            bestDist = d;
            best = (int) i;
        }
    }

    return best;
}


wxString SIM_LIVE_PANE::CursorLabel() const
{
    if( !m_engine || !m_engine->HasResults() || m_engine->GetXAxis().empty() )
        return wxEmptyString;

    const std::vector<double>& xs = m_engine->GetXAxis();
    int                        idx = std::clamp( m_cursorIndex, 0, (int) xs.size() - 1 );
    wxString                   name;

    switch( m_engine->GetSimType() )
    {
    case ST_TRAN: name = wxS( "t" ); break;
    case ST_DC: name = m_engine->GetXUnits() == wxS( "A" ) ? wxS( "I" ) : wxS( "V" ); break;
    default: name = wxS( "f" ); break;
    }

    return name + wxS( " = " ) + SIM_LIVE_ENGINE::FormatValue( xs[idx], m_engine->GetXUnits() );
}


void SIM_LIVE_PANE::setCursorIndex( int aIndex, bool aFromSlider )
{
    m_cursorIndex = std::max( 0, aIndex );

    if( !aFromSlider && m_scrubber->IsEnabled() )
        m_scrubber->SetValue( m_cursorIndex );

    m_cursorText->SetLabel( CursorLabel() );

    if( m_plotTab && m_engine && !m_engine->GetXAxis().empty() )
    {
        const std::vector<double>& xs = m_engine->GetXAxis();
        m_plotTab->SetTrackCursorX( toPlotX( xs[std::min( m_cursorIndex, (int) xs.size() - 1 )] ) );
    }

    updateProbeValues();

    if( m_onCursorChanged )
        m_onCursorChanged();
}


void SIM_LIVE_PANE::rebuildPlot()
{
    bool plottable = m_engine && m_engine->HasResults() && SIM_TAB::IsPlottable( m_engine->GetSimType() )
                     && !m_engine->GetXAxis().empty();

    if( m_plotTab && ( !plottable || m_plotTab->GetSimCommand() != m_engine->GetCommand() ) )
    {
        m_plotSizer->Detach( m_plotTab );
        m_plotTab->Destroy();
        m_plotTab = nullptr;
    }

    m_plotPlaceholder->Show( !plottable );

    // the spacers that centre the placeholder would take half the room from the plot
    for( wxSizerItem* item : m_plotSizer->GetChildren() )
    {
        if( item->IsSpacer() )
            item->Show( !plottable );
    }

    if( !plottable )
    {
        m_plotHolder->Layout();
        return;
    }

    if( !m_plotTab )
    {
        // The trace palette is shared with the classic window: only pick it when that is closed.
        if( !m_frame->Kiway().Player( FRAME_SIMULATOR, false ) )
            SIM_PLOT_COLORS::FillDefaultColorList( wxSystemSettings::GetAppearance().IsDark() );

        m_plotTab = new SIM_PLOT_TAB( m_engine->GetCommand(), m_plotHolder );
        m_plotTab->UpdatePlotColors();
        m_plotTab->ShowLegend( false );
        m_plotSizer->Add( m_plotTab, 1, wxEXPAND );
        bindPlotClicks();
    }

    // Drop traces whose probe was removed, and refill the rest with this run's data.
    std::vector<TRACE*> stale;

    for( const auto& [id, trace] : m_plotTab->GetTraces() )
    {
        bool found = false;

        for( const PROBE& probe : m_probes )
            found |= ( probe.label == trace->GetVectorName() );

        if( !found )
            stale.push_back( trace );
    }

    for( TRACE* trace : stale )
        m_plotTab->DeleteTrace( trace );

    for( const PROBE& probe : m_probes )
        updateTrace( probe );

    for( SIM_VIEW* view : m_plotTab->GetViews() )
        view->Fit();

    m_plotCursorStale = true;

    m_plotHolder->Layout();
}


void SIM_LIVE_PANE::bindPlotClicks()
{
    // A click in the plot (not a zoom drag) moves the cursor there.
    for( SIM_VIEW* view : m_plotTab->GetViews() )
    {
        // the X scale exists once the plot has painted: only then does the cursor's data X map to the plot
        view->Bind( wxEVT_PAINT,
                    [this]( wxPaintEvent& aEvent )
                    {
                        aEvent.Skip();

                        if( m_plotCursorStale )
                        {
                            m_plotCursorStale = false;
                            CallAfter( [this]() { setCursorIndex( m_cursorIndex, false ); } );
                        }
                    } );

        view->Bind( wxEVT_LEFT_DOWN,
                    [this]( wxMouseEvent& aEvent )
                    {
                        m_plotDownPos = aEvent.GetPosition();
                        aEvent.Skip();
                    } );

        view->Bind( wxEVT_LEFT_UP,
                    [this, view]( wxMouseEvent& aEvent )
                    {
                        wxPoint d = aEvent.GetPosition() - m_plotDownPos;

                        if( std::abs( d.x ) < 4 && std::abs( d.y ) < 4 )
                            setCursorIndex( nearestIndex( view->p2x( aEvent.GetX() ) ), false );

                        aEvent.Skip();
                    } );
    }
}


std::vector<double> SIM_LIVE_PANE::probeSeries( const PROBE& aProbe )
{
    std::vector<double> values;

    if( !m_engine || !m_engine->HasResults() )
        return values;

    if( aProbe.kind == PROBE_SEGMENT_CURRENT )
    {
        m_engine->SegmentCurrentSeries( aProbe.sheet, aProbe.net, aProbe.wire, values );
        return values;
    }

    if( !m_engine->GetSignal( aProbe.signal, values ) )
        return values;

    // AC and noise give magnitudes, which have no direction.
    if( !isLogX() && aProbe.sign != 1.0 )
    {
        for( double& v : values )
            v *= aProbe.sign;
    }

    return values;
}


bool SIM_LIVE_PANE::probeValue( const PROBE& aProbe, double* aValue )
{
    if( !m_engine || !m_engine->HasResults() )
        return false;

    if( aProbe.kind == PROBE_SEGMENT_CURRENT )
    {
        for( const SIM_LIVE_SEGMENT& seg : m_engine->WireCurrents( aProbe.sheet, aProbe.net, m_cursorIndex ) )
        {
            if( seg.wire == aProbe.wire && std::isfinite( seg.current ) )
            {
                *aValue = std::abs( seg.current ) * seg.Flow();
                return true;
            }
        }

        return false;
    }

    if( !m_engine->GetValue( aProbe.signal, m_cursorIndex, aValue ) )
        return false;

    if( !isLogX() )
        *aValue *= aProbe.sign;

    return true;
}


void SIM_LIVE_PANE::updateTrace( const PROBE& aProbe )
{
    if( !m_plotTab )
        return;

    int type = SPT_VOLTAGE;

    if( aProbe.kind == PROBE_POWER )
        type = SPT_POWER;
    else if( aProbe.kind != PROBE_VOLTAGE )
        type = SPT_CURRENT;

    switch( m_engine->GetSimType() )
    {
    case ST_AC:
    case ST_NOISE: type |= SPT_AC_GAIN | SPT_LIN_FREQUENCY; break;
    case ST_DC: type |= SPT_SWEEP; break;
    default: type |= SPT_TIME; break;
    }

    std::vector<double> ys = probeSeries( aProbe );
    std::vector<double> xs = m_engine->GetXAxis();

    if( ys.empty() )
        return;

    xs.resize( std::min( xs.size(), ys.size() ) );
    ys.resize( xs.size() );

    TRACE* trace = m_plotTab->GetOrAddTrace( aProbe.label, type, m_plotTab->GetDefaultView() );

    if( !trace )
        return;

    trace->SetTraceColour( aProbe.colour );
    m_plotTab->UpdateTraceStyle( trace );
    m_plotTab->SetTraceData( trace, xs, ys, 1, std::numeric_limits<size_t>::max() );
}


void SIM_LIVE_PANE::addDefaultProbes()
{
    std::vector<wxString> nets;
    SCH_SHEET_PATH&       sheet = m_frame->GetCurrentSheet();

    auto add = [&]( const SCH_ITEM* aItem, const SCH_SHEET_PATH& aSheet )
    {
        std::optional<wxString> net = aItem->GetConnectionName( &aSheet );

        if( net && !net->IsEmpty() && !NET_STATES::IsGroundName( net->ToStdString() )
            && std::find( nets.begin(), nets.end(), *net ) == nets.end() && nets.size() < MAX_AUTO_PROBES )
        {
            nets.push_back( *net );
        }
    };

    if( SCH_SELECTION_TOOL* sel = m_frame->GetToolManager()->GetTool<SCH_SELECTION_TOOL>() )
    {
        for( EDA_ITEM* item : sel->GetSelection() )
        {
            if( item->Type() == SCH_SYMBOL_T )
            {
                for( SCH_PIN* pin : static_cast<SCH_SYMBOL*>( item )->GetPins( &sheet ) )
                    add( pin, sheet );
            }
            else if( SCH_ITEM* schItem = dynamic_cast<SCH_ITEM*>( item ) )
            {
                add( schItem, sheet );
            }
        }
    }

    if( nets.empty() && !m_frame->Schematic().Hierarchy().empty() )
    {
        SCH_SHEET_PATH top = m_frame->Schematic().Hierarchy().front(); // a copy: Hierarchy() is a temporary

        for( SCH_ITEM* item : top.LastScreen()->Items() )
        {
            if( item->Type() == SCH_LABEL_T || item->Type() == SCH_GLOBAL_LABEL_T )
                add( item, top );
        }
    }

    for( const wxString& net : nets )
    {
        PROBE probe;
        probe.kind = PROBE_VOLTAGE;
        probe.net = net;
        probe.signal = SIM_LIVE_ENGINE::NetSignal( net );
        probe.label = wxString::Format( wxS( "V(%s)" ), UnescapeString( net ) );
        AddProbe( probe );
    }
}


void SIM_LIVE_PANE::AddProbe( PROBE aProbe )
{
    for( const PROBE& probe : m_probes )
    {
        if( probe.label == aProbe.label )
            return;
    }

    std::map<wxString, wxColour> used;

    for( const PROBE& probe : m_probes )
        used[probe.label] = probe.colour;

    ensurePlotColours();

    SIM_PLOT_COLORS colours;
    aProbe.colour = colours.GenerateColor( used );

    m_probes.push_back( aProbe );

    long row = m_probeList->InsertItem( m_probeList->GetItemCount(), aProbe.label,
                                        m_images->Add( makeSwatch( aProbe.colour ) ) );
    m_probeList->SetItem( row, 2, wxEmptyString, m_trashImage );

    refreshProbeRow( row );

    if( m_plotTab )
    {
        updateTrace( aProbe );

        for( SIM_VIEW* view : m_plotTab->GetViews() )
            view->Fit();
    }
}


void SIM_LIVE_PANE::removeProbe( long aRow )
{
    if( aRow < 0 || aRow >= (long) m_probes.size() )
        return;

    if( aRow == m_statesRow )
        m_statesRow = -1;
    else if( aRow < m_statesRow )
        m_statesRow--;

    if( m_plotTab )
    {
        for( const auto& [id, trace] : m_plotTab->GetTraces() )
        {
            if( trace->GetVectorName() == m_probes[aRow].label )
            {
                m_plotTab->DeleteTrace( trace );
                break;
            }
        }
    }

    m_probes.erase( m_probes.begin() + aRow );
    m_probeList->DeleteItem( aRow );
}


void SIM_LIVE_PANE::onProbeListClick( wxMouseEvent& aEvent )
{
    int  flags = 0;
    long column = -1;
    long row = m_probeList->HitTest( aEvent.GetPosition(), flags, &column );

    if( row != wxNOT_FOUND && column == 2 )
    {
        CallAfter(
                [this, row]()
                {
                    removeProbe( row );
                } );
        return;
    }

    aEvent.Skip();
}


void SIM_LIVE_PANE::refreshProbeRow( long aRow )
{
    const PROBE& probe = m_probes[aRow];
    double       value = 0.0;
    wxString     text = wxS( "--" );

    if( probeValue( probe, &value ) )
    {
        text = SIM_LIVE_ENGINE::FormatValue(
                value, SIM_LIVE_ENGINE::UnitOf( probe.signal.IsEmpty() ? wxS( "I" ) : probe.signal ) );

        if( m_engine && !probe.ref.IsEmpty() && m_engine->IsEstimated( probe.ref ) )
            text = wxS( "~" ) + text;
    }

    m_probeList->SetItem( aRow, 1, text );
}


void SIM_LIVE_PANE::updateProbeValues()
{
    for( long row = 0; row < (long) m_probes.size(); ++row )
        refreshProbeRow( row );

    // the state the run is in moves with the cursor
    refreshStates();
}
