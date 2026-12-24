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


#include "dialog_inspect_more.h"
#include "dialog_inspect_checks.h"

#include <algorithm>
#include <cmath>
#include <map>

#include <board_commit.h>
#include <board_design_settings.h>
#include <drc/drc_engine.h>
#include <drc/drc_item.h>
#include <drc/drc_rule.h>
#include <footprint.h>
#include <footprint_library_adapter.h>
#include <ki_exception.h>
#include <libraries/library_manager.h>
#include <lset.h>
#include <pcb_edit_frame.h>
#include <pcb_marker.h>
#include <pcb_shape.h>
#include <project.h>
#include <project_pcb.h>
#include <project/project_file.h>
#include <reporter.h>
#include <settings/settings_manager.h>
#include <string_utils.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <widgets/html_window.h>
#include <widgets/wx_infobar.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/config.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/statbox.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>
#include <wx/textdlg.h>

using namespace ANALYSIS;

namespace
{

wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}

std::string s8( const wxString& s )
{
    return std::string( s.ToUTF8() );
}

double mmOf( int v )
{
    return v / 1e6;
}

wxString escHtml( const std::string& aText )
{
    wxString s = u8( aText );
    s.Replace( wxS( "&" ), wxS( "&amp;" ) );
    s.Replace( wxS( "<" ), wxS( "&lt;" ) );
    s.Replace( wxS( ">" ), wxS( "&gt;" ) );
    return s;
}

void selectAndShow( PCB_EDIT_FRAME* aFrame, const std::vector<std::string>& aIds, double x, double y )
{
    EDA_ITEMS             items;
    std::set<std::string> seen;

    for( const std::string& id : aIds )
    {
        if( !seen.insert( id ).second )
            continue;

        if( BOARD_ITEM* it = aFrame->GetBoard()->ResolveItem( KIID( id ), true ) )
            items.push_back( it );
    }

    aFrame->GetToolManager()->RunAction( ACTIONS::selectionClear );

    if( !items.empty() )
        aFrame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );

    aFrame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( x ), pcbIUScale.mmToIU( y ) ) );
}

bool writeText( const wxString& aPath, const std::string& aText )
{
    wxFFile f( aPath, wxS( "wb" ) );
    return f.IsOpened() && f.Write( aText.data(), aText.size() ) == aText.size() && f.Close();
}

std::string plural( size_t n, const char* aWord )
{
    return std::to_string( n ) + " " + aWord + ( n == 1 ? "" : "s" );
}

} // namespace


namespace ANALYSIS
{

bool RunDrcWithRules( PCB_EDIT_FRAME* aFrame, const std::string* aRules, const std::set<wxString>& aProviders,
                      std::vector<DRC_HIT>& aHits, wxString& aError )
{
    BOARD*                      board = aFrame->GetBoard();
    BOARD_DESIGN_SETTINGS&      bds = board->GetDesignSettings();
    std::shared_ptr<DRC_ENGINE> engine = bds.m_DRCEngine;
    wxString                    own = board->GetDesignRulesPath();
    wxString                    temp;

    if( !engine )
    {
        aError = _( "The board has no DRC engine." );
        return false;
    }

    auto restore = [&]()
    {
        if( !aRules )
            return;

        try
        {
            engine->InitEngine( own );
        }
        catch( ... )
        {
            // the board's own rules did not compile before either; DRC says so when it runs
        }

        if( !temp.IsEmpty() )
            wxRemoveFile( temp );
    };

    try
    {
        if( aRules )
        {
            if( aRules->empty() )
            {
                engine->InitEngine( wxFileName( wxFileName::GetTempDir(), wxS( "junction-no-rules.kicad_dru" ) ) );
            }
            else
            {
                temp = wxFileName::CreateTempFileName( wxS( "junction-rule-set" ) );

                if( temp.IsEmpty() || !writeText( temp, *aRules ) )
                {
                    aError = _( "Cannot write a temporary rules file." );
                    return false;
                }

                engine->InitEngine( wxFileName( temp ) );
            }
        }
        else if( !engine->RulesValid() )
        {
            engine->InitEngine( own );
        }
    }
    catch( const PARSE_ERROR& e )
    {
        aError = e.What();
        restore();
        return false;
    }

    engine->SetProviderFilter( aProviders );
    engine->SetViolationHandler(
            [&]( const std::shared_ptr<DRC_ITEM>& aItem, const VECTOR2I& aPos, int aLayer,
                 const std::function<void( PCB_MARKER* )>& aPathGenerator )
            {
                DRC_HIT  h;
                SEVERITY sev = bds.GetSeverity( aItem->GetErrorCode() );

                if( aItem->GetErrorCode() == DRCE_GENERIC_WARNING )
                    sev = RPT_SEVERITY_WARNING;
                else if( aItem->GetErrorCode() == DRCE_GENERIC_ERROR )
                    sev = RPT_SEVERITY_ERROR;
                else if( DRC_RULE* rule = aItem->GetViolatingRule();
                         rule && rule->m_Severity != RPT_SEVERITY_UNDEFINED )
                    sev = rule->m_Severity;

                if( sev == RPT_SEVERITY_IGNORE )
                    return;

                h.code = s8( aItem->GetSettingsKey() );
                h.severity = sev == RPT_SEVERITY_ERROR ? "error" : "warning";
                h.text = s8( aItem->GetErrorMessage( false ) );
                h.x = mmOf( aPos.x );
                h.y = mmOf( aPos.y );

                for( const KIID& id : { aItem->GetMainItemID(), aItem->GetAuxItemID(), aItem->GetAuxItem2ID(),
                                        aItem->GetAuxItem3ID() } )
                {
                    if( id != niluuid )
                        h.ids.push_back( id.AsStdString() );
                }

                aHits.push_back( std::move( h ) );
            } );

    engine->RunTests( aFrame->GetUserUnits(), false, false );
    engine->ClearViolationHandler();
    engine->SetProviderFilter( {} );
    restore();
    return true;
}


nlohmann::json ProjectJson( PCB_EDIT_FRAME* aFrame )
{
    nlohmann::json out = nlohmann::json::object();

    if( std::optional<nlohmann::json> j = aFrame->Prj().GetProjectFile().GetJson( "junction" ) )
        out["junction"] = *j;

    return out;
}


bool LiveDrcOn()
{
    bool on = false;
    wxConfigBase::Get()->Read( wxS( "JunctionLiveDrc" ), &on, false );
    return on;
}

} // namespace ANALYSIS


// ---------------------------------------------------------------- Printed Electronics

DIALOG_PRINTED_ELECTRONICS::DIALOG_PRINTED_ELECTRONICS( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Printed Electronics" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    m_was = PrintedSettings( ProjectJson( aFrame ) );
    BOARD* board = aFrame->GetBoard();

    for( PCB_LAYER_ID l : board->GetEnabledLayers().UIOrder() )
    {
        if( !IsCopperLayer( l ) )
            m_layers.push_back( s8( LSET::Name( l ) ) );
    }

    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            _( "Conductive ink layers are printed one over another. Where two nets cross on different layers, a "
               "printed dielectric patch must separate them. Patches are filled shapes or zones on the dielectric "
               "layer, the wider trace plus the margin on every side." ) );
    intro->Wrap( FromDIP( 600 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    m_on = new wxCheckBox( this, wxID_ANY,
                           _( "This board is printed electronics: check that every crossing has dielectric under "
                              "it" ) );
    m_on->SetValue( m_was.enabled );
    outer->Add( m_on, 0, wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    wxFlexGridSizer* form = new wxFlexGridSizer( 3, 4, 8 );
    form->Add( new wxStaticText( this, wxID_ANY, _( "Dielectric layer:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_layer = new wxChoice( this, wxID_ANY );

    std::string pick = m_was.layer;

    if( std::find( m_layers.begin(), m_layers.end(), pick ) == m_layers.end() )
    {
        auto user = std::find_if( m_layers.begin(), m_layers.end(),
                                  []( const std::string& l ) { return l.rfind( "User.", 0 ) == 0; } );
        pick = user != m_layers.end() ? *user : !m_layers.empty() ? m_layers[0] : std::string( "User.1" );
    }

    for( size_t i = 0; i < m_layers.size(); i++ )
    {
        m_layer->Append( u8( m_layers[i] ) );

        if( m_layers[i] == pick )
            m_layer->SetSelection( (int) i );
    }

    form->Add( m_layer, 0, wxEXPAND );
    form->AddSpacer( 0 );
    form->Add( new wxStaticText( this, wxID_ANY, _( "Margin:" ) ), 0, wxALIGN_CENTER_VERTICAL );
    m_margin = new wxTextCtrl( this, wxID_ANY, u8( Num( m_was.margin, 4 ) ), wxDefaultPosition, wxDefaultSize,
                               wxTE_PROCESS_ENTER );
    form->Add( m_margin, 0, wxEXPAND );
    form->Add( new wxStaticText( this, wxID_ANY, _( "mm" ) ), 0, wxALIGN_CENTER_VERTICAL );
    outer->Add( form, 0, wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    outer->Add( m_summary, 0, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    m_list = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 600 ), FromDIP( 240 ) ),
                             wxLC_REPORT | wxLC_SINGLE_SEL );
    m_list->InsertColumn( 0, _( "Status" ), wxLIST_FORMAT_LEFT, FromDIP( 120 ) );
    m_list->InsertColumn( 1, _( "Crossing" ), wxLIST_FORMAT_LEFT, FromDIP( 330 ) );
    m_list->InsertColumn( 2, _( "At" ), wxLIST_FORMAT_LEFT, FromDIP( 130 ) );
    outer->Add( m_list, 1, wxEXPAND | wxALL, 8 );

    wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   patches = new wxButton( this, wxID_ANY, _( "Add Dielectric Patches" ) );
    buttons->Add( patches, 0, wxRIGHT, 8 );
    buttons->AddStretchSpacer();
    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_OK, _( "Save" ) ) );
    std->AddButton( new wxButton( this, wxID_CANCEL ) );
    std->Realize();
    buttons->Add( std, 0 );
    outer->Add( buttons, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();

    m_layer->Bind( wxEVT_CHOICE, [this]( wxCommandEvent& ) { run(); } );
    m_margin->Bind( wxEVT_TEXT_ENTER, [this]( wxCommandEvent& ) { run(); } );
    m_margin->Bind( wxEVT_KILL_FOCUS, [this]( wxFocusEvent& e ) { run(); e.Skip(); } );
    patches->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { addPatches(); } );
    m_list->Bind( wxEVT_LIST_ITEM_SELECTED,
                  [this]( wxListEvent& e )
                  {
                      long i = e.GetIndex();

                      if( i >= 0 && i < (long) m_found.size() )
                      {
                          const CROSSING& c = m_found[i];
                          selectAndShow( m_frame, { c.ids[0], c.ids[1] }, c.x, c.y );
                      }
                  } );

    run();
}


PRINTED_SETTINGS DIALOG_PRINTED_ELECTRONICS::settings() const
{
    PRINTED_SETTINGS s;
    s.enabled = m_on->GetValue();
    int sel = m_layer->GetSelection();
    s.layer = sel >= 0 && sel < (int) m_layers.size() ? m_layers[sel] : m_was.layer;
    double v = 0;
    wxString t = m_margin->GetValue();
    t.Replace( wxS( "," ), wxS( "." ) );
    s.margin = t.Strip( wxString::both ).ToCDouble( &v ) && v >= 0 ? v : m_was.margin;
    return s;
}


void DIALOG_PRINTED_ELECTRONICS::run()
{
    PRINTED_SETTINGS s = settings();
    m_found = Crossovers( m_frame->GetBoard(), s );
    size_t open = std::count_if( m_found.begin(), m_found.end(), []( const CROSSING& c ) { return !c.covered; } );

    m_summary->SetLabel( u8( plural( m_found.size(), "crossing" ) + " of different nets on different layers, "
                             + std::to_string( open ) + " without dielectric." ) );
    m_list->DeleteAllItems();

    for( size_t i = 0; i < m_found.size() && i < 400; i++ )
    {
        const CROSSING& c = m_found[i];
        auto            netName = []( const std::string& n ) { return n.empty() ? std::string( "(no net)" ) : n; };
        long            row = m_list->InsertItem( (long) i, c.covered ? _( "Covered" ) : _( "Needs dielectric" ) );
        m_list->SetItem( row, 1, u8( netName( c.nets[0] ) + " (" + c.layers[0] + ") × " + netName( c.nets[1] ) + " ("
                                     + c.layers[1] + ")" ) );
        m_list->SetItem( row, 2, u8( ToFixed( c.x, 2 ) + ", " + ToFixed( c.y, 2 ) ) );

        if( !c.covered )
            m_list->SetItemTextColour( row, wxColour( 0xd1, 0x24, 0x2f ) );
    }
}


void DIALOG_PRINTED_ELECTRONICS::addPatches()
{
    PRINTED_SETTINGS   s = settings();
    std::vector<PATCH> boxes = DielectricPatches( m_frame->GetBoard(), s );

    if( boxes.empty() )
    {
        wxMessageBox( _( "Every crossing already has dielectric under it." ), _( "Printed Electronics" ),
                      wxOK | wxICON_INFORMATION, this );
        return;
    }

    BOARD*       board = m_frame->GetBoard();
    PCB_LAYER_ID layer = board->GetLayerID( u8( s.layer ) );

    if( layer == UNDEFINED_LAYER )
    {
        wxMessageBox( wxString::Format( _( "The board has no layer %s." ), u8( s.layer ) ), _( "Printed Electronics" ),
                      wxOK | wxICON_ERROR, this );
        return;
    }

    BOARD_COMMIT commit( m_frame );

    for( const PATCH& b : boxes )
    {
        PCB_SHAPE* r = new PCB_SHAPE( board, SHAPE_T::RECTANGLE );
        r->SetStart( VECTOR2I( pcbIUScale.mmToIU( b.x0 ), pcbIUScale.mmToIU( b.y0 ) ) );
        r->SetEnd( VECTOR2I( pcbIUScale.mmToIU( b.x1 ), pcbIUScale.mmToIU( b.y1 ) ) );
        r->SetStroke( STROKE_PARAMS( 0, LINE_STYLE::SOLID ) );
        r->SetFilled( true );
        r->SetLayer( layer );
        commit.Add( r );
    }

    commit.Push( _( "Add Dielectric Patches" ) );
    run();
}


bool DIALOG_PRINTED_ELECTRONICS::TransferDataFromWindow()
{
    PRINTED_SETTINGS s = settings();

    if( s.enabled == m_was.enabled && s.layer == m_was.layer && s.margin == m_was.margin )
        return true;

    PROJECT_FILE&  pf = m_frame->Prj().GetProjectFile();
    nlohmann::json next = { { "enabled", s.enabled }, { "dielectric_layer", s.layer }, { "margin", s.margin } };
    pf.Set<nlohmann::json>( "junction.printed_electronics", next );

    if( !m_frame->GetSettingsManager()->SaveProject() )
    {
        wxMessageBox( _( "The setting was not saved: the project file cannot be written." ), _( "Printed Electronics" ),
                      wxOK | wxICON_ERROR, this );
    }

    return true;
}


// ---------------------------------------------------------------- Design Rule Sets

namespace
{

const std::map<std::string, wxString>& kindLabel()
{
    static const std::map<std::string, wxString> m = {
        { "custom", _( "Outside every set" ) },
        { "set", _( "Rule set" ) },
        { "constraint_manager", _( "Inspect > Constraint Manager" ) },
        { "clearance_matrix", _( "Inspect > Clearance Matrix" ) },
        { "fab", _( "Inspect > Manufacturing Checks" ) },
    };
    return m;
}

std::string hitKey( const DRC_HIT& m )
{
    return m.code + "|" + std::to_string( std::llround( m.x * 1000 ) ) + "|"
           + std::to_string( std::llround( m.y * 1000 ) ) + "|" + m.text;
}

} // namespace


DIALOG_RULE_SETS::DIALOG_RULE_SETS( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Design Rule Sets" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    m_text = ReadRulesFile( aFrame );
    m_sets = RuleSets( m_text );

    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
            _( "Group the custom rules per interface or manufacturer, check one set at a time, or switch a set off. "
               "Board Setup's own constraints are the same in every set and are not counted here." ) );
    intro->Wrap( FromDIP( 860 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    wxBoxSizer* cols = new wxBoxSizer( wxHORIZONTAL );
    wxBoxSizer* left = new wxBoxSizer( wxVERTICAL );
    m_setList = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 320 ), FromDIP( 260 ) ),
                                wxLC_REPORT | wxLC_SINGLE_SEL );
    m_setList->EnableCheckBoxes( true );
    m_setList->SetMinSize( wxSize( FromDIP( 320 ), FromDIP( 200 ) ) );
    m_setList->InsertColumn( 0, _( "Set" ), wxLIST_FORMAT_LEFT, FromDIP( 190 ) );
    m_setList->InsertColumn( 1, _( "Rules" ), wxLIST_FORMAT_RIGHT, FromDIP( 50 ) );
    m_setList->InsertColumn( 2, _( "E/W" ), wxLIST_FORMAT_RIGHT, FromDIP( 60 ) );
    left->Add( m_setList, 1, wxEXPAND );

    wxBoxSizer* b1 = new wxBoxSizer( wxHORIZONTAL );
    m_new = new wxButton( this, wxID_ANY, _( "New Set..." ) );
    m_rename = new wxButton( this, wxID_ANY, _( "Rename..." ) );
    m_delete = new wxButton( this, wxID_ANY, _( "Delete" ) );
    b1->Add( m_new, 0, wxRIGHT, 4 );
    b1->Add( m_rename, 0, wxRIGHT, 4 );
    b1->Add( m_delete, 0 );
    left->Add( b1, 0, wxTOP, 6 );

    wxBoxSizer* b2 = new wxBoxSizer( wxHORIZONTAL );
    m_check = new wxButton( this, wxID_ANY, _( "Check Set" ) );
    m_checkAll = new wxButton( this, wxID_ANY, _( "Check Each Set" ) );
    b2->Add( m_check, 0, wxRIGHT, 4 );
    b2->Add( m_checkAll, 0 );
    left->Add( b2, 0, wxTOP, 6 );
    cols->Add( left, 0, wxEXPAND | wxRIGHT, 10 );

    wxBoxSizer* right = new wxBoxSizer( wxVERTICAL );
    m_ruleList = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 480 ), FromDIP( 260 ) ),
                                 wxLC_REPORT );
    m_ruleList->InsertColumn( 0, _( "Rule" ), wxLIST_FORMAT_LEFT, FromDIP( 460 ) );
    m_ruleList->SetMinSize( wxSize( FromDIP( 480 ), FromDIP( 200 ) ) );
    right->Add( m_ruleList, 1, wxEXPAND );

    wxBoxSizer* b3 = new wxBoxSizer( wxHORIZONTAL );
    m_move = new wxButton( this, wxID_ANY, _( "Move to" ) );
    m_moveTo = new wxChoice( this, wxID_ANY );
    b3->Add( m_move, 0, wxRIGHT, 4 );
    b3->Add( m_moveTo, 1 );
    right->Add( b3, 0, wxEXPAND | wxTOP, 6 );
    m_info = new wxStaticText( this, wxID_ANY, wxEmptyString );
    right->Add( m_info, 0, wxEXPAND | wxTOP, 6 );
    cols->Add( right, 1, wxEXPAND );
    outer->Add( cols, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    m_resultList = new wxListCtrl( this, wxID_ANY, wxDefaultPosition, wxSize( -1, FromDIP( 170 ) ),
                                   wxLC_REPORT | wxLC_SINGLE_SEL );
    m_resultList->InsertColumn( 0, _( "Severity" ), wxLIST_FORMAT_LEFT, FromDIP( 130 ) );
    m_resultList->InsertColumn( 1, _( "Check" ), wxLIST_FORMAT_LEFT, FromDIP( 170 ) );
    m_resultList->InsertColumn( 2, _( "Message" ), wxLIST_FORMAT_LEFT, FromDIP( 520 ) );
    m_resultList->SetMinSize( wxSize( -1, FromDIP( 170 ) ) );
    m_resultList->Hide();
    outer->Add( m_resultList, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 8 );

    wxStdDialogButtonSizer* std = new wxStdDialogButtonSizer();
    std->AddButton( new wxButton( this, wxID_OK, _( "Save" ) ) );
    std->AddButton( new wxButton( this, wxID_CANCEL ) );
    std->Realize();
    outer->Add( std, 0, wxEXPAND | wxALL, 8 );

    SetSizerAndFit( outer );
    Centre();

    m_setList->Bind( wxEVT_LIST_ITEM_SELECTED,
                     [this]( wxListEvent& e )
                     {
                         if( m_drawing )
                             return;

                         m_sel = (int) e.GetIndex();
                         draw();
                     } );

    auto onCheck = [this]( wxListEvent& e )
    {
        if( m_drawing )
            return;

        int i = (int) e.GetIndex();

        if( i < 0 || i >= (int) m_sets.size() )
            return;

        const RULE_SET& st = m_sets[i];

        if( m_readOnly || st.kind != "set" )
        {
            drawSets();   // always on: put the tick back
            return;
        }

        RULE_SET_EDIT ed;
        ed.set = st.name;
        ed.enabled = m_setList->IsItemChecked( i );
        apply( ed, st.name );
    };

    m_setList->Bind( wxEVT_LIST_ITEM_CHECKED, onCheck );
    m_setList->Bind( wxEVT_LIST_ITEM_UNCHECKED, onCheck );
    m_ruleList->Bind( wxEVT_LIST_ITEM_SELECTED, [this]( wxListEvent& ) { draw(); } );
    m_ruleList->Bind( wxEVT_LIST_ITEM_DESELECTED, [this]( wxListEvent& ) { draw(); } );

    m_new->Bind( wxEVT_BUTTON,
                 [this]( wxCommandEvent& )
                 {
                     wxTextEntryDialog dlg( this, _( "Name of the new rule set:" ), _( "New Rule Set" ) );

                     if( dlg.ShowModal() != wxID_OK )
                         return;

                     RULE_SET_EDIT ed;
                     ed.set = s8( dlg.GetValue().Strip( wxString::both ) );
                     ed.create = true;
                     apply( ed, ed.set );
                 } );

    m_rename->Bind( wxEVT_BUTTON,
                    [this]( wxCommandEvent& )
                    {
                        const RULE_SET&   st = m_sets[m_sel];
                        wxTextEntryDialog dlg( this, _( "New name:" ), _( "Rename Rule Set" ), u8( st.name ) );

                        if( dlg.ShowModal() != wxID_OK )
                            return;

                        RULE_SET_EDIT ed;
                        ed.set = st.name;
                        ed.rename = s8( dlg.GetValue().Strip( wxString::both ) );
                        apply( ed, *ed.rename );
                    } );

    m_delete->Bind( wxEVT_BUTTON,
                    [this]( wxCommandEvent& )
                    {
                        const RULE_SET& st = m_sets[m_sel];
                        wxString        msg = wxString::Format( _( "Delete the rule set \"%s\"? Its %s go back to "
                                                                   "Custom rules." ),
                                                                u8( st.name ), u8( plural( st.rules.size(), "rule" ) ) );

                        if( wxMessageBox( msg, _( "Delete Rule Set" ), wxYES_NO | wxNO_DEFAULT | wxICON_QUESTION,
                                          this ) != wxYES )
                        {
                            return;
                        }

                        RULE_SET_EDIT ed;
                        ed.set = st.name;
                        ed.remove = true;
                        apply( ed, CUSTOM_RULE_SET );
                    } );

    m_check->Bind( wxEVT_BUTTON,
                   [this]( wxCommandEvent& )
                   {
                       std::vector<std::string> names = { m_sets[m_sel].name };
                       runCheck( &names );
                   } );
    m_checkAll->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { runCheck( nullptr ); } );

    m_move->Bind( wxEVT_BUTTON,
                  [this]( wxCommandEvent& )
                  {
                      std::vector<std::string> rules = pickedRules();

                      if( m_moveTo->GetSelection() < 0 || rules.empty() )
                          return;

                      RULE_SET_EDIT ed;
                      ed.set = s8( m_moveTo->GetStringSelection() );
                      ed.rules = rules;
                      apply( ed, m_sets[m_sel].name );
                  } );

    m_resultList->Bind( wxEVT_LIST_ITEM_SELECTED,
                        [this]( wxListEvent& e )
                        {
                            long i = e.GetIndex();

                            if( i < 0 || i >= (long) m_resultRows.size() || m_resultRows[i].second < 0 )
                                return;

                            const DRC_HIT& m = m_results[m_resultRows[i].first].markers[m_resultRows[i].second];
                            selectAndShow( m_frame, m.ids, m.x, m.y );
                        } );

    draw();
}


std::vector<std::string> DIALOG_RULE_SETS::pickedRules() const
{
    std::vector<std::string> out;
    long                     i = -1;
    const RULE_SET&          st = m_sets[m_sel];

    while( ( i = m_ruleList->GetNextItem( i, wxLIST_NEXT_ALL, wxLIST_STATE_SELECTED ) ) != -1 )
    {
        if( i < (long) st.rules.size() )
            out.push_back( st.rules[i] );
    }

    return out;
}


void DIALOG_RULE_SETS::apply( const RULE_SET_EDIT& aEdit, const std::string& aSelect )
{
    if( m_readOnly )
        return;

    try
    {
        m_text = EditRuleSets( m_text, aEdit );
    }
    catch( const RULE_SET_ERROR& e )
    {
        wxMessageBox( u8( e.what() ), _( "Design Rule Sets" ), wxOK | wxICON_WARNING, this );
        drawSets();
        return;
    }

    m_dirty = true;
    m_sets = RuleSets( m_text );
    m_sel = 0;

    for( size_t i = 0; i < m_sets.size(); i++ )
    {
        if( m_sets[i].name == aSelect )
            m_sel = (int) i;
    }

    m_results.clear();
    m_ruleList->DeleteAllItems();
    draw();
}


void DIALOG_RULE_SETS::runCheck( const std::vector<std::string>* aNames )
{
    // the web's checkRuleSets: each set's rules on their own, keeping the violations those rules raise (named after
    // one of its rules) or that the board's setup alone does not raise
    std::vector<RULE_SET> sets;

    for( const RULE_SET& s : m_sets )
    {
        bool want = aNames && !aNames->empty()
                            ? std::find( aNames->begin(), aNames->end(), s.name ) != aNames->end()
                            : !s.rules.empty();

        if( want )
            sets.push_back( s );
    }

    wxBusyCursor         busy;
    std::vector<DRC_HIT> baseHits;
    wxString             err;
    std::string          none;

    if( !RunDrcWithRules( m_frame, &none, {}, baseHits, err ) )
    {
        wxMessageBox( err, _( "Design Rule Sets" ), wxOK | wxICON_ERROR, this );
        return;
    }

    std::set<std::string> base;

    for( const DRC_HIT& h : baseHits )
        base.insert( hitKey( h ) );

    m_results.clear();

    for( const RULE_SET& set : sets )
    {
        CHECK                 r;
        std::set<std::string> mine( set.rules.begin(), set.rules.end() );
        std::vector<DRC_HIT>  hits;
        std::string           text = RuleSetText( m_text, { set.name } );

        r.set = set.name;
        r.kind = set.kind;

        if( !RunDrcWithRules( m_frame, &text, {}, hits, err ) )
        {
            r.error = s8( err );
        }
        else
        {
            for( DRC_HIT& h : hits )
            {
                std::optional<std::string> rule = RuleOfMessage( h.text );

                if( rule ? mine.count( *rule ) > 0 : !base.count( hitKey( h ) ) )
                    r.markers.push_back( std::move( h ) );
            }
        }

        r.errors = (int) std::count_if( r.markers.begin(), r.markers.end(),
                                        []( const DRC_HIT& h ) { return h.severity == "error"; } );
        r.warnings = (int) r.markers.size() - r.errors;
        m_results.push_back( std::move( r ) );
    }

    drawResults();
    drawSets();
}


void DIALOG_RULE_SETS::drawResults()
{
    m_resultList->DeleteAllItems();
    m_resultRows.clear();

    if( m_results.empty() )
    {
        if( m_resultList->IsShown() )
        {
            m_resultList->SetMinSize( wxSize( -1, FromDIP( 170 ) ) );
    m_resultList->Hide();
            Layout();
        }

        return;
    }

    for( int k = 0; k < (int) m_results.size(); k++ )
    {
        const CHECK& r = m_results[k];
        long         row = m_resultList->InsertItem( m_resultList->GetItemCount(), u8( r.set ) );
        wxString     what = !r.error.empty() ? wxString::Format( _( "could not run: %s" ), u8( r.error ) )
                                             : u8( plural( r.errors, "error" ) + ", " + plural( r.warnings, "warning" ) );
        m_resultList->SetItem( row, 2, what );
        m_resultList->SetItemTextColour( row, ( !r.error.empty() || r.errors ) ? wxColour( 0xcc, 0x33, 0x33 )
                                              : r.warnings                     ? wxColour( 0xc0, 0x80, 0x00 )
                                                                               : wxColour( 0x20, 0x90, 0x80 ) );
        wxFont f = m_resultList->GetFont();
        f.SetWeight( wxFONTWEIGHT_BOLD );
        m_resultList->SetItemFont( row, f );
        m_resultRows.push_back( { k, -1 } );

        for( int i = 0; i < (int) r.markers.size() && i < 200; i++ )
        {
            const DRC_HIT& m = r.markers[i];
            long           mr = m_resultList->InsertItem( m_resultList->GetItemCount(), u8( m.severity ) );
            m_resultList->SetItem( mr, 1, u8( m.code ) );
            m_resultList->SetItem( mr, 2, u8( m.text ) );
            m_resultList->SetItemTextColour( mr, m.severity == "error" ? wxColour( 0xcc, 0x33, 0x33 )
                                                                       : wxColour( 0xc0, 0x80, 0x00 ) );
            m_resultRows.push_back( { k, i } );
        }
    }

    if( !m_resultList->IsShown() )
    {
        m_resultList->Show();
        // grow the dialog for the results rather than squeeze the lists
        wxSize sz = GetSize();
        SetSize( sz.x, sz.y + m_resultList->GetSize().y + FromDIP( 16 ) );
        Layout();
    }
}


void DIALOG_RULE_SETS::drawSets()
{
    m_drawing = true;
    m_setList->DeleteAllItems();

    for( size_t i = 0; i < m_sets.size(); i++ )
    {
        const RULE_SET& st = m_sets[i];
        long            row = m_setList->InsertItem( (long) i, u8( st.name ) );
        m_setList->SetItem( row, 1, wxString::Format( wxS( "%d" ), (int) st.rules.size() ) );
        m_setList->CheckItem( row, st.enabled );

        for( const CHECK& r : m_results )
        {
            if( r.set == st.name )
            {
                m_setList->SetItem( row, 2, !r.error.empty() ? wxString( wxS( "!" ) )
                                                             : wxString::Format( wxS( "%d/%d" ), r.errors, r.warnings ) );
            }
        }

        if( !st.enabled )
            m_setList->SetItemTextColour( row, wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    }

    if( m_sel >= 0 && m_sel < (int) m_sets.size() )
        m_setList->SetItemState( m_sel, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );

    m_drawing = false;
}


void DIALOG_RULE_SETS::draw()
{
    if( m_sel < 0 || m_sel >= (int) m_sets.size() )
        m_sel = 0;

    const RULE_SET& st = m_sets[m_sel];

    if( m_ruleList->GetItemCount() != (int) st.rules.size()
        || ( !st.rules.empty() && m_ruleList->GetItemText( 0 ) != u8( st.rules[0] ) ) )
    {
        drawSets();
        m_ruleList->DeleteAllItems();

        for( size_t i = 0; i < st.rules.size(); i++ )
            m_ruleList->InsertItem( (long) i, u8( st.rules[i] ) );
    }

    bool editable = st.kind == "set" && !m_readOnly;
    m_rename->Enable( editable );
    m_delete->Enable( editable );
    m_new->Enable( !m_readOnly );
    m_check->Enable( !st.rules.empty() );

    m_moveTo->Clear();

    for( const RULE_SET& x : m_sets )
    {
        if( x.name != st.name && ( x.kind == "set" || x.kind == "custom" ) )
            m_moveTo->Append( u8( x.name ) );
    }

    if( m_moveTo->GetCount() )
        m_moveTo->SetSelection( 0 );

    bool canMove = !m_readOnly && ( st.kind == "set" || st.kind == "custom" ) && m_moveTo->GetCount()
                   && !pickedRules().empty();
    m_move->Enable( canMove );
    m_moveTo->Enable( canMove );

    wxString info = kindLabel().at( st.kind );

    if( st.kind == "set" && !st.enabled )
        info += _( " (off)" );

    info += wxS( ". " );
    info += ( st.kind == "set" || st.kind == "custom" )
                    ? _( "Select rules (Ctrl/Shift for several), then Move to another set." )
                    : _( "Edit these rules in their own dialog." );

    if( st.rules.empty() )
    {
        info += wxS( " " );
        info += st.kind == "set" ? _( "No rules yet: select rules in another set and Move them here." )
                                 : _( "No rules." );
    }

    m_info->SetLabel( info );
    m_info->Wrap( FromDIP( 470 ) );
    drawResults();
}


bool DIALOG_RULE_SETS::TransferDataFromWindow()
{
    if( m_readOnly || !m_dirty )
        return true;

    wxString error;

    if( !WriteRulesFile( m_frame, m_text, error ) )
    {
        wxMessageBox( error, _( "Design Rule Sets" ), wxOK | wxICON_ERROR, this );
        return false;
    }

    return true;
}


// ---------------------------------------------------------------- Library Drift

namespace
{

/// The lines a reporter is given, one per Report().
class LINES_REPORTER : public REPORTER
{
public:
    REPORTER& Report( const wxString& aText, SEVERITY aSeverity = RPT_SEVERITY_UNDEFINED ) override
    {
        REPORTER::Report( aText, aSeverity );
        lines.push_back( s8( aText ) );
        return *this;
    }

    std::vector<std::string> lines;
};

bool byRef( const std::string& a, const std::string& b )
{
    return StrNumCmp( u8( a ), u8( b ), CMP_T::IGNORE_CASE ) < 0;
}

int rank( const std::string& s )
{
    return s == "library_missing" ? 0 : s == "not_in_library" ? 1 : s == "differs" ? 2 : 3;
}

wxString statusText( const std::string& s )
{
    if( s == "differs" )
        return _( "Differs from library" );

    if( s == "library_missing" )
        return _( "Library missing" );

    if( s == "not_in_library" )
        return _( "Not in library" );

    return _( "Matches library" );
}

std::string joinRefs( const std::vector<std::string>& v )
{
    std::string out;

    for( size_t i = 0; i < v.size(); i++ )
        out += ( i ? ", " : "" ) + v[i];

    return out;
}

} // namespace


std::vector<DIALOG_LIBRARY_DRIFT::ROW> DIALOG_LIBRARY_DRIFT::Drift( BOARD* aBoard )
{
    std::vector<ROW>                                    rows;
    std::vector<std::string>                            order;
    std::map<std::string, std::vector<FOOTPRINT*>>      groups;
    PROJECT*                                            project = aBoard->GetProject();

    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::string id = std::string( fp->GetFPID().Format().c_str() );

        if( id.empty() || id.find( ':' ) == std::string::npos )
            continue;

        if( !groups.count( id ) )
            order.push_back( id );

        groups[id].push_back( fp );
    }

    if( !project )
        return rows;

    FOOTPRINT_LIBRARY_ADAPTER* adapter = PROJECT_PCB::FootprintLibAdapter( project );

    for( const std::string& id : order )
    {
        std::vector<FOOTPRINT*>& list = groups[id];
        ROW                      row;
        row.id = id;

        for( FOOTPRINT* fp : list )
            row.refs.push_back( s8( fp->GetReference() ) );

        std::sort( row.refs.begin(), row.refs.end(), byRef );

        LIB_ID             fpid = list[0]->GetFPID();
        wxString           lib = fpid.GetLibNickname();
        std::string        lib8 = s8( UnescapeString( lib ) );
        LIBRARY_TABLE_ROW* tableRow = nullptr;

        if( std::optional<LIBRARY_TABLE_ROW*> optRow = adapter->GetRow( lib ); optRow )
            tableRow = *optRow;

        if( !tableRow || !adapter->HasLibrary( lib, true ) )
        {
            row.status = "library_missing";
            row.lines.push_back( "The library '" + lib8 + "' is not in the project's or the global library table"
                                 + std::string( tableRow ? " (it is disabled)" : "" ) + "." );
            rows.push_back( row );
            continue;
        }

        if( !adapter->IsLibraryLoaded( lib ) )
        {
            row.status = "library_missing";
            row.lines.push_back( "The library '" + lib8 + "' was not found at '"
                                 + s8( LIBRARY_MANAGER::GetFullURI( tableRow, true ) ) + "'." );
            rows.push_back( row );
            continue;
        }

        std::unique_ptr<FOOTPRINT> libFp;

        try
        {
            libFp.reset( adapter->LoadFootprint( lib, fpid.GetLibItemName(), true ) );
        }
        catch( const IO_ERROR& )
        {
        }

        if( !libFp )
        {
            row.status = "not_in_library";
            row.lines.push_back( "'" + id + "' is not in the library '" + lib8 + "' any more." );
            rows.push_back( row );
            continue;
        }

        std::vector<std::pair<std::string, std::vector<std::string>>> per;

        for( FOOTPRINT* fp : list )
        {
            LINES_REPORTER r;
            fp->FootprintNeedsUpdate( libFp.get(), BOARD_ITEM::COMPARE_FLAGS::DRC, &r );

            for( const std::string& l : r.lines )
            {
                auto it = std::find_if( per.begin(), per.end(), [&]( const auto& p ) { return p.first == l; } );

                if( it == per.end() )
                    per.push_back( { l, { s8( fp->GetReference() ) } } );
                else
                    it->second.push_back( s8( fp->GetReference() ) );
            }
        }

        for( auto& [l, refs] : per )
        {
            if( refs.size() == list.size() )
            {
                row.lines.push_back( l );
            }
            else
            {
                std::sort( refs.begin(), refs.end(), byRef );
                std::string t = l;

                if( !t.empty() && t.back() == '.' )
                    t.pop_back();

                row.lines.push_back( t + " (" + joinRefs( refs ) + ")." );
            }
        }

        row.status = row.lines.empty() ? "same" : "differs";
        rows.push_back( row );
    }

    std::stable_sort( rows.begin(), rows.end(),
                      []( const ROW& a, const ROW& b )
                      {
                          if( rank( a.status ) != rank( b.status ) )
                              return rank( a.status ) < rank( b.status );

                          return a.id < b.id;
                      } );
    return rows;
}


std::string DIALOG_LIBRARY_DRIFT::ReportText( const std::vector<ROW>& aRows )
{
    std::map<std::string, int> n;

    for( const ROW& r : aRows )
        n[r.status]++;

    std::string out = "Library drift report (board footprints)\n" + std::to_string( aRows.size() )
                      + " library items: " + std::to_string( n["differs"] ) + " differ, "
                      + std::to_string( n["not_in_library"] ) + " not in their library, "
                      + std::to_string( n["library_missing"] ) + " with a missing library, "
                      + std::to_string( n["same"] ) + " match.\n\n";

    for( const ROW& r : aRows )
    {
        if( r.status == "same" )
            continue;

        out += r.id + " [" + s8( statusText( r.status ) ) + "] " + joinRefs( r.refs ) + "\n";

        for( const std::string& l : r.lines )
            out += "    " + l + "\n";
    }

    return out;
}


DIALOG_LIBRARY_DRIFT::DIALOG_LIBRARY_DRIFT( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Library Drift Report" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );
    m_summary = new wxStaticText( this, wxID_ANY, wxEmptyString );
    outer->Add( m_summary, 0, wxEXPAND | wxALL, 8 );
    m_list = new HTML_WINDOW( this, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 660 ), FromDIP( 340 ) ) );
    outer->Add( m_list, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );
    wxCheckBox* all = new wxCheckBox( this, wxID_ANY, _( "Also list footprints that match their library" ) );
    outer->Add( all, 0, wxALL, 8 );

    wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   update = new wxButton( this, wxID_ANY, _( "Update Footprints from Library..." ) );
    wxButton*   save = new wxButton( this, wxID_ANY, _( "Save..." ) );
    buttons->Add( update, 0, wxRIGHT, 6 );
    buttons->Add( save, 0 );
    buttons->AddStretchSpacer();
    buttons->Add( new wxButton( this, wxID_CANCEL, _( "Close" ) ), 0 );
    outer->Add( buttons, 0, wxEXPAND | wxALL, 8 );
    SetSizerAndFit( outer );
    Centre();

    all->Bind( wxEVT_CHECKBOX,
               [this, all]( wxCommandEvent& )
               {
                   m_all = all->GetValue();
                   draw();
               } );
    update->Bind( wxEVT_BUTTON,
                  [this]( wxCommandEvent& )
                  {
                      EndModal( wxID_CANCEL );
                      m_frame->GetToolManager()->PostAction( PCB_ACTIONS::updateFootprints );
                  } );
    save->Bind( wxEVT_BUTTON,
                [this]( wxCommandEvent& )
                {
                    wxFileName   fn( m_frame->GetBoard()->GetFileName() );
                    wxFileDialog dlg( this, _( "Save Library Drift Report" ), fn.GetPath(),
                                      wxS( "library-drift-footprints.txt" ), wxS( "Text (*.txt)|*.txt" ),
                                      wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

                    if( dlg.ShowModal() == wxID_OK && !writeText( dlg.GetPath(), ReportText( m_rows ) ) )
                        wxMessageBox( _( "Cannot write the file." ), _( "Library Drift Report" ), wxOK | wxICON_ERROR, this );
                } );

    {
        wxBusyCursor busy;
        m_rows = Drift( aFrame->GetBoard() );
    }

    draw();
}


void DIALOG_LIBRARY_DRIFT::draw()
{
    std::map<std::string, int> n;

    for( const ROW& r : m_rows )
        n[r.status]++;

    m_summary->SetLabel( wxString::Format( _( "%d footprint%s checked: %d differ from their library, %d not in their "
                                              "library, %d with a missing library, %d match." ),
                                           (int) m_rows.size(), m_rows.size() == 1 ? wxString() : wxString( wxS( "s" ) ),
                                           n["differs"], n["not_in_library"], n["library_missing"], n["same"] ) );

    wxString html;
    int      shown = 0;

    for( const ROW& r : m_rows )
    {
        if( !m_all && r.status == "same" )
            continue;

        shown++;
        wxString colour = r.status == "same" ? wxS( "#808080" ) : r.status == "differs" ? wxS( "#c08000" )
                                                                                         : wxS( "#d03030" );
        html += wxS( "<p><b>" ) + escHtml( r.id ) + wxS( "</b> <font color='" ) + colour + wxS( "'>" )
                + statusText( r.status ) + wxS( "</font><br><font color='#808080'>" ) + escHtml( joinRefs( r.refs ) )
                + wxS( "</font>" );

        for( const std::string& l : r.lines )
            html += wxS( "<br>&nbsp;&nbsp;&nbsp;" ) + escHtml( l );

        html += wxS( "</p>" );
    }

    if( !shown )
        html = m_rows.empty() ? _( "No library footprints in this design." ) : _( "Every footprint matches its library." );

    m_list->SetPage( html );
}


// ---------------------------------------------------------------- Live DRC

namespace
{

/// The checks the full DRC keeps for itself (pcb-tools/live-drc.ts SKIP).
const std::set<std::string>& skipCodes()
{
    static const std::set<std::string> s = { "unconnected_items", "track_dangling", "via_dangling", "invalid_outline",
                                             "length_out_of_range", "skew_out_of_range",
                                             "diff_pair_uncoupled_length_too_long", "missing_footprint",
                                             "extra_footprint", "net_conflict", "lib_footprint_mismatch",
                                             "lib_footprint_issues", "footprint_symbol_mismatch",
                                             "duplicate_footprints" };
    return s;
}

/// The tests that look at one place at a time: quick enough to run after every edit.
const std::set<wxString>& liveProviders()
{
    static const std::set<wxString> s = { wxS( "clearance" ), wxS( "edge_clearance" ), wxS( "hole_to_hole_clearance" ),
                                          wxS( "courtyard_clearance" ), wxS( "annular_width" ), wxS( "diameter" ),
                                          wxS( "hole_size" ), wxS( "width" ), wxS( "disallow" ),
                                          wxS( "silk_clearance" ), wxS( "text_dimensions" ),
                                          wxS( "track angle" ), wxS( "segment_length" ), wxS( "microvia_stack" ) };
    return s;
}

} // namespace


LIVE_DRC::LIVE_DRC( PCB_EDIT_FRAME* aFrame ) : m_frame( aFrame )
{
    m_timer.SetOwner( this );
    Bind( wxEVT_TIMER, &LIVE_DRC::onTimer, this );
}


LIVE_DRC::~LIVE_DRC()
{
    m_timer.Stop();
    Detach();
}


void LIVE_DRC::Attach()
{
    BOARD* board = m_frame->GetBoard();

    if( board == m_board )
        return;

    // a new board: the old one (and its markers) is already gone when the tools are reset, so it is only forgotten
    m_board = board;
    m_live.clear();
    m_pending.clear();

    if( m_board )
        m_board->AddListener( this );
}


void LIVE_DRC::Detach()
{
    if( m_board && m_board == m_frame->GetBoard() )
        m_board->RemoveListener( this );

    m_board = nullptr;
}


bool LIVE_DRC::Toggle()
{
    bool on = !LiveDrcOn();
    wxConfigBase::Get()->Write( wxS( "JunctionLiveDrc" ), on );
    wxConfigBase::Get()->Flush();

    if( !on )
        Clear();

    Attach();
    m_frame->GetInfoBar()->ShowMessageFor( on ? _( "Live DRC on: rule violations are marked as you edit" )
                                              : _( "Live DRC off" ),
                                           2500 );
    return on;
}


void LIVE_DRC::Clear()
{
    if( !m_board || m_live.empty() )
    {
        m_live.clear();
        return;
    }

    m_busy = true;
    BOARD_COMMIT commit( m_frame );

    for( const KIID& id : m_live )
    {
        if( BOARD_ITEM* m = m_board->ResolveItem( id, true ) )
        {
            if( m->Type() == PCB_MARKER_T )
                commit.Remove( m );
        }
    }

    commit.Push( _( "Live DRC" ), SKIP_UNDO | SKIP_SET_DIRTY );
    m_live.clear();
    m_busy = false;
}


void LIVE_DRC::note( BOARD_ITEM* aItem )
{
    if( m_busy || !aItem || aItem->Type() == PCB_MARKER_T || !LiveDrcOn() )
        return;

    m_pending.insert( aItem->m_Uuid );

    if( !m_timer.IsRunning() )
        m_timer.StartOnce( 350 );
}


void LIVE_DRC::OnBoardItemAdded( BOARD& aBoard, BOARD_ITEM* aItem )
{
    note( aItem );
}


void LIVE_DRC::OnBoardItemsAdded( BOARD& aBoard, std::vector<BOARD_ITEM*>& aItems )
{
    for( BOARD_ITEM* it : aItems )
        note( it );
}


void LIVE_DRC::OnBoardItemRemoved( BOARD& aBoard, BOARD_ITEM* aItem )
{
    note( aItem );
}


void LIVE_DRC::OnBoardItemsRemoved( BOARD& aBoard, std::vector<BOARD_ITEM*>& aItems )
{
    for( BOARD_ITEM* it : aItems )
        note( it );
}


void LIVE_DRC::OnBoardItemChanged( BOARD& aBoard, BOARD_ITEM* aItem )
{
    note( aItem );
}


void LIVE_DRC::OnBoardItemsChanged( BOARD& aBoard, std::vector<BOARD_ITEM*>& aItems )
{
    for( BOARD_ITEM* it : aItems )
        note( it );
}


void LIVE_DRC::OnBoardCompositeUpdate( BOARD& aBoard, std::vector<BOARD_ITEM*>& aAdded,
                                       std::vector<BOARD_ITEM*>& aRemoved, std::vector<BOARD_ITEM*>& aChanged )
{
    for( auto* list : { &aAdded, &aRemoved, &aChanged } )
    {
        for( BOARD_ITEM* it : *list )
            note( it );
    }
}


void LIVE_DRC::onTimer( wxTimerEvent& aEvent )
{
    run();
}


void LIVE_DRC::run()
{
    std::set<KIID> changed;
    std::swap( changed, m_pending );

    if( !m_board || m_board != m_frame->GetBoard() || !LiveDrcOn() || changed.empty() )
        return;

    // the area of the changed items still on the board, 2 mm round
    BOX2I                 area;
    bool                  any = false;
    std::set<std::string> ids;

    for( const KIID& id : changed )
    {
        ids.insert( id.AsStdString() );
        BOARD_ITEM* it = m_board->ResolveItem( id, true );

        if( !it || it->Type() == PCB_MARKER_T || it->GetParent() != m_board )
            continue;

        BOX2I b = it->GetBoundingBox();

        if( any )
            area.Merge( b );
        else
            area = b;

        any = true;
    }

    std::vector<DRC_HIT> hits;
    wxString             err;

    if( any )
    {
        BOX2I grown = area;
        grown.Inflate( pcbIUScale.mmToIU( 2 ) );

        if( !RunDrcWithRules( m_frame, nullptr, liveProviders(), hits, err ) )
            return;

        BOX2I inside = area;
        inside.Inflate( pcbIUScale.mmToIU( 0.01 ) );
        std::vector<DRC_HIT> keep;

        for( DRC_HIT& h : hits )
        {
            if( skipCodes().count( h.code ) )
                continue;

            bool mine = std::any_of( h.ids.begin(), h.ids.end(), [&]( const std::string& i ) { return ids.count( i ); } );
            VECTOR2I at( pcbIUScale.mmToIU( h.x ), pcbIUScale.mmToIU( h.y ) );

            if( mine || inside.Contains( at ) )
                keep.push_back( std::move( h ) );
        }

        hits.swap( keep );
    }

    // merge: the live markers of the re-checked area or of a changed item go, the new ones come
    m_busy = true;
    BOARD_COMMIT          commit( m_frame );
    std::set<std::string> have;
    BOX2I                 inside = area;
    inside.Inflate( pcbIUScale.mmToIU( 0.01 ) );

    for( auto it = m_live.begin(); it != m_live.end(); )
    {
        PCB_MARKER* m = dynamic_cast<PCB_MARKER*>( m_board->ResolveItem( *it, true ) );

        if( !m )
        {
            it = m_live.erase( it );
            continue;
        }

        std::shared_ptr<RC_ITEM> rc = m->GetRCItem();
        bool                     touched = any && inside.Contains( m->GetPosition() );

        for( const KIID& id : { rc->GetMainItemID(), rc->GetAuxItemID(), rc->GetAuxItem2ID(), rc->GetAuxItem3ID() } )
        {
            if( id != niluuid && changed.count( id ) )
                touched = true;
        }

        if( touched )
        {
            commit.Remove( m );
            it = m_live.erase( it );
        }
        else
        {
            ++it;
        }
    }

    // the full DRC's markers and the live ones still standing are not marked twice (10 nm, the web's 4 decimals)
    for( PCB_MARKER* m : m_board->Markers() )
    {
        if( commit.GetStatus( m ) == CHT_REMOVE )
            continue;

        std::shared_ptr<RC_ITEM> rc = m->GetRCItem();
        have.insert( s8( rc->GetSettingsKey() ) + "|" + std::to_string( m->GetPosition().x / 100 ) + "|"
                     + std::to_string( m->GetPosition().y / 100 ) );
    }

    int added = 0;
    wxString first;

    for( const DRC_HIT& h : hits )
    {
        VECTOR2I    at( pcbIUScale.mmToIU( h.x ), pcbIUScale.mmToIU( h.y ) );
        std::string key = h.code + "|" + std::to_string( at.x / 100 ) + "|" + std::to_string( at.y / 100 );

        if( !have.insert( key ).second || m_live.size() >= 500 )
            continue;

        std::shared_ptr<DRC_ITEM> item = DRC_ITEM::Create( u8( h.code ) );

        if( !item )
            continue;

        item->SetErrorMessage( u8( h.text ) );
        std::vector<KIID> kiids;

        for( const std::string& i : h.ids )
            kiids.emplace_back( i );

        item->SetItems( kiids );

        PCB_MARKER* marker = new PCB_MARKER( item, at );
        commit.Add( marker );
        m_live.insert( marker->m_Uuid );

        if( h.severity == "error" )
        {
            if( !added )
                first = u8( h.text );

            added++;
        }
    }

    commit.Push( _( "Live DRC" ), SKIP_UNDO | SKIP_SET_DIRTY );
    m_busy = false;

    if( added )
    {
        m_frame->GetInfoBar()->ShowMessageFor( wxString::Format( _( "Live DRC: %d violation%s here (%s)" ), added,
                                                                 added == 1 ? wxString() : wxString( wxS( "s" ) ),
                                                                 first ),
                                               3500, wxICON_WARNING );
    }
}
