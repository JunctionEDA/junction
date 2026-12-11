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

#include "dialog_constraint_manager.h"
#include "dialog_inspect_checks.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <regex>

#include <board.h>
#include <board_connected_item.h>
#include <eda_units.h>
#include <board_design_settings.h>
#include <netclass.h>
#include <netinfo.h>
#include <pcb_edit_frame.h>
#include <project.h>
#include <project/net_settings.h>
#include <project/project_file.h>
#include <settings/settings_manager.h>
#include <tool/action_manager.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <tools/pcb_selection_tool.h>
#include <widgets/wx_grid.h>
#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/checklst.h>
#include <wx/choice.h>
#include <wx/dcclient.h>
#include <wx/listctrl.h>
#include <wx/msgdlg.h>
#include <wx/notebook.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/splitter.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>

using namespace ANALYSIS::CM;

std::string                ANALYSIS::CM::g_tuneGroupRequest;
DIALOG_CONSTRAINT_MANAGER* DIALOG_CONSTRAINT_MANAGER::s_open = nullptr;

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

const std::vector<std::pair<std::string, wxString>>& sections()
{
    static const std::vector<std::pair<std::string, wxString>> s = { { "class", _( "Net Classes" ) },
                                                                     { "chain", _( "Net Chains" ) },
                                                                     { "pair", _( "Differential Pairs" ) },
                                                                     { "net", _( "Nets" ) } };
    return s;
}

const wxColour& teal()
{
    static const wxColour c( 0, 128, 128 );
    return c;
}

const wxColour& red()
{
    static const wxColour c( 200, 30, 30 );
    return c;
}

/// A cell that shows a greyed hint while it is empty (what applies there now).
class HINT_RENDERER : public wxGridCellStringRenderer
{
public:
    explicit HINT_RENDERER( const wxString& aHint ) : m_hint( aHint ) {}

    void Draw( wxGrid& aGrid, wxGridCellAttr& aAttr, wxDC& aDC, const wxRect& aRect, int aRow, int aCol,
               bool aSelected ) override
    {
        wxGridCellStringRenderer::Draw( aGrid, aAttr, aDC, aRect, aRow, aCol, aSelected );

        if( aGrid.GetCellValue( aRow, aCol ).IsEmpty() && !m_hint.IsEmpty() )
        {
            aDC.SetTextForeground( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
            aDC.SetFont( aAttr.GetFont() );
            wxRect r = aRect;
            r.Deflate( 4, 0 );
            aDC.DrawLabel( m_hint, r, wxALIGN_RIGHT | wxALIGN_CENTER_VERTICAL );
        }
    }

    wxGridCellRenderer* Clone() const override { return new HINT_RENDERER( m_hint ); }

private:
    wxString m_hint;
};

std::optional<int> classValue( const NETCLASS* nc, const std::string& aKey )
{
    if( !nc )
        return std::nullopt;

    if( aKey == "track_width" )
        return nc->GetTrackWidthOpt();

    if( aKey == "clearance" )
        return nc->GetClearanceOpt();

    if( aKey == "via_diameter" )
        return nc->GetViaDiameterOpt();

    if( aKey == "via_drill" )
        return nc->GetViaDrillOpt();

    if( aKey == "diff_pair_gap" )
        return nc->GetDiffPairGapOpt();

    return std::nullopt;
}

const char* const CLASS_KEYS[] = { "track_width", "clearance", "via_diameter", "via_drill", "diff_pair_gap" };

std::regex globRegex( const std::string& aPattern )
{
    std::string re = "^";

    for( char c : aPattern )
    {
        if( c == '*' )
            re += ".*";
        else if( c == '?' )
            re += ".";
        else if( std::strchr( ".+^${}()|[]\\", c ) )
            re += std::string( "\\" ) + c;
        else
            re += c;
    }

    return std::regex( re + "$", std::regex::icase );
}

} // namespace


void DIALOG_CONSTRAINT_MANAGER::Open( PCB_EDIT_FRAME* aFrame, bool aGroups )
{
    if( s_open )
    {
        s_open->Remeasure();

        if( aGroups )
            s_open->m_book->SetSelection( 4 );

        s_open->Raise();
        return;
    }

    s_open = new DIALOG_CONSTRAINT_MANAGER( aFrame, aGroups );
    s_open->Show( true );
}


DIALOG_CONSTRAINT_MANAGER::~DIALOG_CONSTRAINT_MANAGER()
{
    if( s_open == this )
        s_open = nullptr;
}


DIALOG_CONSTRAINT_MANAGER::DIALOG_CONSTRAINT_MANAGER( PCB_EDIT_FRAME* aFrame, bool aGroups ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "Constraint Manager" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_frame( aFrame )
{
    m_dru = ANALYSIS::ReadRulesFile( m_frame );
    m_model = ReadModel( m_dru );

    std::shared_ptr<NET_SETTINGS> ns = m_frame->Prj().GetProjectFile().NetSettings();
    m_classNames.push_back( "Default" );

    for( const auto& [name, nc] : ns->GetNetclasses() )
    {
        if( name != wxS( "Default" ) )
            m_classNames.push_back( s8( name ) );
    }

    for( const std::string& n : m_classNames )
    {
        std::shared_ptr<NETCLASS> nc = n == "Default" ? ns->GetDefaultNetclass()
                                                      : ns->GetNetclasses().at( u8( n ) );

        for( const char* k : CLASS_KEYS )
            m_classes[n][k] = classValue( nc.get(), k );
    }

    m_classesWas = m_classes;
    m_actuals = BoardActuals( m_frame->GetBoard() );

    if( m_actuals.names.size() > 150 )
        m_collapsed.insert( "net" );

    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );

    // the bar over the worksheets
    wxBoxSizer* bar = new wxBoxSizer( wxHORIZONTAL );
    wxTextCtrl* filter = new wxTextCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxSize( FromDIP( 220 ), -1 ) );
    filter->SetHint( _( "Filter by name" ) );
    wxCheckBox* only = new wxCheckBox( this, wxID_ANY, _( "Only rows with constraints" ) );
    wxButton*   refresh = new wxButton( this, wxID_ANY, _( "Refresh" ) );
    refresh->SetToolTip( _( "Measure the board again" ) );
    wxButton* matrix = new wxButton( this, wxID_ANY, _( "Clearance Matrix..." ) );
    matrix->SetToolTip( _( "Clearance between two net classes" ) );
    bar->Add( filter, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 8 );
    bar->Add( only, 0, wxALIGN_CENTER_VERTICAL );
    bar->AddStretchSpacer();
    bar->Add( refresh, 0, wxRIGHT, 4 );
    bar->Add( matrix, 0 );
    outer->Add( bar, 0, wxEXPAND | wxALL, 8 );

    filter->Bind( wxEVT_TEXT,
                  [this, filter]( wxCommandEvent& )
                  {
                      m_filter = filter->GetValue().Strip( wxString::both ).Lower();
                      fillAll();
                  } );
    only->Bind( wxEVT_CHECKBOX,
                [this, only]( wxCommandEvent& )
                {
                    m_onlySet = only->GetValue();
                    fillAll();
                } );
    refresh->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { Remeasure(); } );
    matrix->Bind( wxEVT_BUTTON,
                  [this]( wxCommandEvent& )
                  {
                      if( m_dirty && !save() )
                          return;

                      DIALOG_CLEARANCE_MATRIX dlg( m_frame );

                      if( dlg.ShowModal() == wxID_OK )
                          m_dru = ANALYSIS::ReadRulesFile( m_frame );
                  } );

    m_book = new wxNotebook( this, wxID_ANY );
    buildSheets();
    buildGroups( m_book );
    outer->Add( m_book, 1, wxEXPAND | wxLEFT | wxRIGHT, 8 );

    m_why = new wxStaticText( this, wxID_ANY, wxEmptyString );
    m_why->SetForegroundColour( red() );
    outer->Add( m_why, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 8 );

    wxStaticText* note = new wxStaticText(
            this, wxID_ANY,
            wxString::Format( _( "Lengths in %s, delays in ps. Empty cells use what applies there now (greyed). Saved "
                                 "as KiCad custom rules (a marked block of the rules file) and the project's net "
                                 "classes, which the DRC, the router and the length tuner follow." ),
                              EDA_UNIT_UTILS::GetLabel( m_frame->GetUserUnits() ) ) );
    note->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    note->Wrap( FromDIP( 1100 ) );
    outer->Add( note, 0, wxEXPAND | wxALL, 8 );

    wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   saveBtn = new wxButton( this, wxID_ANY, _( "Save" ) );
    wxButton*   apply = new wxButton( this, wxID_ANY, _( "Apply" ) );
    wxButton*   close = new wxButton( this, wxID_ANY, _( "Cancel" ) );
    buttons->AddStretchSpacer();
    buttons->Add( apply, 0, wxRIGHT, 4 );
    buttons->Add( close, 0, wxRIGHT, 4 );
    buttons->Add( saveBtn, 0 );
    saveBtn->SetDefault();
    outer->Add( buttons, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    apply->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { save(); } );
    saveBtn->Bind( wxEVT_BUTTON,
                   [this]( wxCommandEvent& )
                   {
                       if( save() )
                           Destroy();
                   } );
    close->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { Close(); } );
    Bind( wxEVT_CLOSE_WINDOW,
          [this]( wxCloseEvent& aEvent )
          {
              if( m_dirty && aEvent.CanVeto()
                  && wxMessageBox( _( "Close the Constraint Manager without saving its changes?" ),
                                   _( "Constraint Manager" ), wxYES_NO | wxICON_QUESTION, this )
                             != wxYES )
              {
                  aEvent.Veto();
                  return;
              }

              Destroy();
          } );

    SetSizer( outer );
    SetSize( FromDIP( wxSize( 1180, 760 ) ) );
    fillAll();
    drawGroups();
    m_book->SetSelection( aGroups ? 4 : 0 );
    Centre();
}


void DIALOG_CONSTRAINT_MANAGER::Remeasure()
{
    m_actuals = BoardActuals( m_frame->GetBoard() );
    m_currentDone = false;
    fillAll();
    drawGroups();
}


// ---------------------------------------------------------------- model access

OBJECT* DIALOG_CONSTRAINT_MANAGER::find( const std::string& aKind, const std::string& aName )
{
    for( OBJECT& o : m_model.objects )
    {
        if( o.kind == aKind && o.name == aName )
            return &o;
    }

    return nullptr;
}


OBJECT& DIALOG_CONSTRAINT_MANAGER::obj( const std::string& aKind, const std::string& aName )
{
    if( OBJECT* o = find( aKind, aName ) )
        return *o;

    OBJECT o;
    o.kind = aKind;
    o.name = aName;
    m_model.objects.push_back( o );
    return m_model.objects.back();
}


std::vector<DIALOG_CONSTRAINT_MANAGER::ROW> DIALOG_CONSTRAINT_MANAGER::rowsOf( const std::string& aKind ) const
{
    std::vector<ROW> out;

    if( aKind == "class" )
    {
        for( const std::string& n : m_classNames )
            out.push_back( { "class", n, n, {}, {}, false } );
    }
    else if( aKind == "chain" )
    {
        for( const auto& [name, a] : m_actuals.chains )
            out.push_back( { "chain", name, name, a.nets, a, true } );
    }
    else if( aKind == "pair" )
    {
        for( const auto& [p, a] : m_actuals.pairs )
            out.push_back( { "pair", PairName( p ), PairLabel( PairName( p ) ), { p.P, p.N }, a, true } );
    }
    else
    {
        for( const std::string& n : m_actuals.names )
            out.push_back( { "net", n, n, { n }, m_actuals.Net( n ), true } );
    }

    return out;
}


std::optional<int> DIALOG_CONSTRAINT_MANAGER::inherit( const ROW& aRow, const std::string& aKey ) const
{
    if( aRow.kind == "class" || aRow.nets.empty() )
        return std::nullopt;

    std::shared_ptr<NET_SETTINGS> ns = m_frame->Prj().GetProjectFile().NetSettings();
    std::shared_ptr<NETCLASS>     nc = ns->GetEffectiveNetClass( u8( aRow.nets[0] ) );
    return classValue( nc.get(), aKey );
}


// ---------------------------------------------------------------- units

wxString DIALOG_CONSTRAINT_MANAGER::len( double aMm ) const
{
    return m_frame->StringFromValue( aMm * pcbIUScale.IU_PER_MM, false );
}


std::optional<double> DIALOG_CONSTRAINT_MANAGER::parseLen( const wxString& aText, bool& aBad ) const
{
    aBad = false;
    wxString t = aText.Strip( wxString::both );

    if( t.IsEmpty() )
        return std::nullopt;

    double v = EDA_UNIT_UTILS::UI::DoubleValueFromString( pcbIUScale, m_frame->GetUserUnits(), t ) / pcbIUScale.IU_PER_MM;

    if( !std::isfinite( v ) || v < 0 )
    {
        aBad = true;
        return std::nullopt;
    }

    return v;
}


wxString DIALOG_CONSTRAINT_MANAGER::shown( double v, const std::string& aUnit ) const
{
    if( aUnit == "ps" )
        return wxString::Format( wxS( "%.2f ps" ), v );

    return len( std::round( v * 1e4 ) / 1e4 ) + wxS( " " ) + EDA_UNIT_UTILS::GetLabel( m_frame->GetUserUnits() );
}


wxString DIALOG_CONSTRAINT_MANAGER::valText( const std::optional<double>& v, const std::string& aUnit ) const
{
    if( !v )
        return wxEmptyString;

    return aUnit == "ps" ? u8( JsNum( std::round( *v * 1000 ) / 1000 ) ) : len( *v );
}


// ---------------------------------------------------------------- the worksheets

void DIALOG_CONSTRAINT_MANAGER::buildSheets()
{
    using C = CELL;
    auto na = []( const ROW& ) { C c; c.state = 1; return c; };

    // an editable number in a model field
    auto numCol = [this]( const wxString& aTitle, std::function<std::optional<double>*( OBJECT& )> aField,
                          std::function<std::string( const ROW& )> aUnit, std::function<wxString( const ROW& )> aHint,
                          bool aInt = false, bool aPlain = false ) -> COL
    {
        COL col;
        col.title = aTitle;
        col.show = [this, aField, aUnit, aHint, aInt, aPlain]( const ROW& r ) -> CELL
        {
            CELL    c;
            OBJECT* o = find( r.kind, r.name );
            std::optional<double>* f = o ? aField( *o ) : nullptr;

            if( f && *f )
                c.text = aInt ? wxString::Format( wxS( "%d" ), (int) std::trunc( **f ) )
                         : aPlain ? u8( JsNum( std::round( **f * 1000 ) / 1000 ) )
                                  : valText( *f, aUnit ? aUnit( r ) : "mm" );

            if( aHint )
                c.hint = aHint( r );

            return c;
        };
        col.set = [this, aField, aUnit, aInt, aPlain]( const ROW& r, const wxString& t ) -> bool
        {
            std::optional<double> v;
            wxString              s = t.Strip( wxString::both );

            if( !s.IsEmpty() )
            {
                double d = 0;
                bool   bad = false;

                if( aInt || aPlain || ( aUnit && aUnit( r ) == "ps" ) )
                {
                    s.Replace( wxS( "," ), wxS( "." ) );
                    bad = !s.ToCDouble( &d ) || !std::isfinite( d ) || d < 0;
                    v = d;
                }
                else
                {
                    v = parseLen( s, bad );
                }

                if( bad )
                    return false;
            }

            *aField( obj( r.kind, r.name ) ) = v;
            return true;
        };
        return col;
    };

    auto momCol = [&]( const wxString& aTitle, std::optional<MOM> OBJECT::*aMember, int aPart,
                       std::function<std::string( const ROW& )> aUnit, std::function<wxString( const ROW& )> aHint )
    {
        return numCol( aTitle,
                       [aMember, aPart]( OBJECT& o ) -> std::optional<double>*
                       {
                           if( !( o.*aMember ) )
                               o.*aMember = MOM();

                           MOM& m = *( o.*aMember );
                           return aPart == 0 ? &m.min : aPart == 1 ? &m.opt : &m.max;
                       },
                       aUnit, aHint );
    };

    auto field = []( std::optional<double> OBJECT::*aMember )
    {
        return [aMember]( OBJECT& o ) -> std::optional<double>* { return &( o.*aMember ); };
    };

    auto hintOf = [this]( const std::string& aKey ) -> std::function<wxString( const ROW& )>
    {
        return [this, aKey]( const ROW& r ) -> wxString
        {
            std::optional<int> v = inherit( r, aKey );
            return v ? len( *v / pcbIUScale.IU_PER_MM ) : wxString();
        };
    };

    // a net class's own value (the project's net classes)
    auto proCol = [this]( const wxString& aTitle, const std::string& aKey ) -> COL
    {
        COL col;
        col.title = aTitle;
        col.show = [this, aKey]( const ROW& r ) -> CELL
        {
            CELL                      c;
            const std::optional<int>& v = m_classes[r.name][aKey];

            if( v )
                c.text = len( *v / pcbIUScale.IU_PER_MM );

            return c;
        };
        col.set = [this, aKey]( const ROW& r, const wxString& t ) -> bool
        {
            bool                  bad = false;
            std::optional<double> v = parseLen( t, bad );

            if( bad )
                return false;

            // like Board Setup, a class always keeps its track width and clearance
            if( !v && ( aKey == "track_width" || aKey == "clearance" ) )
                return true;

            m_classes[r.name][aKey] = v ? std::optional<int>( KiROUND( *v * pcbIUScale.IU_PER_MM ) ) : std::nullopt;
            return true;
        };
        return col;
    };

    auto unitOf = [this]( const ROW& r ) -> std::string
    {
        OBJECT* o = find( r.kind, r.name );
        return o ? o->lengthUnit : "mm";
    };

    auto phaseUnitOf = [this, unitOf]( const ROW& r ) -> std::string
    {
        OBJECT* o = find( r.kind, r.name );
        return o && o->phase ? o->phaseUnit : unitOf( r );
    };

    auto actual = []( const wxString& aText, std::optional<wxString> aWhy ) -> CELL
    {
        CELL c;
        c.text = aText;
        c.state = !aWhy ? 2 : aWhy->IsEmpty() ? 3 : 4;
        c.why = aWhy ? *aWhy : wxString();
        return c;
    };

    auto txt = []( const wxString& aText ) -> CELL
    {
        CELL c;
        c.text = aText;
        c.state = 5;
        return c;
    };

    // which column builder applies to which kind
    auto when = []( std::set<std::string> aKinds, COL aCol, std::function<CELL( const ROW& )> aElse ) -> COL
    {
        COL out = aCol;
        out.show = [aKinds, aCol, aElse]( const ROW& r ) { return aKinds.count( r.kind ) ? aCol.show( r ) : aElse( r ); };

        if( aCol.set )
            out.set = [aKinds, aCol]( const ROW& r, const wxString& t )
            { return aKinds.count( r.kind ) ? aCol.set( r, t ) : true; };

        return out;
    };

    auto split = [&]( const wxString& aTitle, COL aClass, COL aOther ) -> COL
    {
        COL out;
        out.title = aTitle;
        out.show = [aClass, aOther]( const ROW& r ) { return r.kind == "class" ? aClass.show( r ) : aOther.show( r ); };
        out.set = [aClass, aOther]( const ROW& r, const wxString& t )
        { return r.kind == "class" ? ( aClass.set ? aClass.set( r, t ) : true ) : ( aOther.set ? aOther.set( r, t ) : true ); };
        return out;
    };

    std::vector<std::string> all = { "class", "chain", "pair", "net" };
    std::function<wxString( const ROW& )> noHint;

    // Physical
    {
        SHEET s;
        s.kinds = all;
        s.cols.push_back( momCol( _( "Track width\nMin" ), &OBJECT::width, 0, nullptr, noHint ) );
        s.cols.push_back( split( _( "Track width\nOpt" ), proCol( "", "track_width" ),
                                 momCol( "", &OBJECT::width, 1, nullptr, hintOf( "track_width" ) ) ) );
        s.cols.push_back( momCol( _( "Track width\nMax" ), &OBJECT::width, 2, nullptr, noHint ) );
        s.cols.push_back( split( _( "Via\nDiameter" ), proCol( "", "via_diameter" ),
                                 when( { "pair", "net" },
                                       numCol( "", field( &OBJECT::viaDiameter ), nullptr, hintOf( "via_diameter" ) ),
                                       na ) ) );
        s.cols.push_back( split( _( "Via\nDrill" ), proCol( "", "via_drill" ),
                                 when( { "pair", "net" },
                                       numCol( "", field( &OBJECT::viaDrill ), nullptr, hintOf( "via_drill" ) ), na ) ) );
        s.cols.push_back( when( { "class", "pair" }, momCol( _( "Diff pair gap\nMin" ), &OBJECT::gap, 0, nullptr, noHint ),
                                na ) );
        s.cols.push_back( split( _( "Diff pair gap\nOpt" ), proCol( "", "diff_pair_gap" ),
                                 when( { "pair" }, momCol( "", &OBJECT::gap, 1, nullptr, hintOf( "diff_pair_gap" ) ),
                                       na ) ) );
        s.cols.push_back( when( { "class", "pair" }, momCol( _( "Diff pair gap\nMax" ), &OBJECT::gap, 2, nullptr, noHint ),
                                na ) );
        s.cols.push_back( when( { "class", "pair" },
                                numCol( _( "Max\nuncoupled" ), field( &OBJECT::uncoupled ), nullptr, noHint ), na ) );
        s.cols[3].title = _( "Via\nDiameter" );
        m_sheets.push_back( s );
    }

    // Spacing
    {
        SHEET s;
        s.kinds = all;
        s.cols.push_back( split( _( "Clearance" ), proCol( "", "clearance" ),
                                 numCol( "", field( &OBJECT::clearance ), nullptr, hintOf( "clearance" ) ) ) );
        COL nc;
        nc.title = _( "Net class" );
        nc.show = [this, txt]( const ROW& r ) -> CELL
        {
            if( r.kind == "class" || r.nets.empty() )
                return txt( wxEmptyString );

            std::shared_ptr<NET_SETTINGS> ns = m_frame->Prj().GetProjectFile().NetSettings();
            return txt( ns->GetEffectiveNetClass( u8( r.nets[0] ) )->GetHumanReadableName() );
        };
        s.cols.push_back( nc );
        m_sheets.push_back( s );
    }

    // Electrical
    {
        SHEET s;
        s.kinds = all;
        COL unit;
        unit.title = _( "Unit" );
        unit.choices = { EDA_UNIT_UTILS::GetLabel( m_frame->GetUserUnits() ), wxS( "ps" ) };
        unit.show = [this, unitOf]( const ROW& r ) -> CELL
        {
            CELL c;
            c.text = unitOf( r ) == "ps" ? wxString( wxS( "ps" ) ) : EDA_UNIT_UTILS::GetLabel( m_frame->GetUserUnits() );
            return c;
        };
        unit.set = [this]( const ROW& r, const wxString& t ) -> bool
        {
            obj( r.kind, r.name ).lengthUnit = t == wxS( "ps" ) ? "ps" : "mm";
            return true;
        };
        s.cols.push_back( unit );
        s.cols.push_back( momCol( _( "Length / delay\nMin" ), &OBJECT::length, 0, unitOf, noHint ) );
        s.cols.push_back( momCol( _( "Length / delay\nOpt" ), &OBJECT::length, 1, unitOf, noHint ) );
        s.cols.push_back( momCol( _( "Length / delay\nMax" ), &OBJECT::length, 2, unitOf, noHint ) );

        COL lenAct;
        lenAct.title = _( "Length / delay\nActual" );
        lenAct.show = [this, unitOf, actual]( const ROW& r ) -> CELL
        {
            if( r.kind == "class" || !r.hasActual )
                return CELL{ wxEmptyString, wxEmptyString, wxEmptyString, 2 };

            std::string u = unitOf( r );
            double      v = u == "ps" ? r.actual.delay : r.actual.length;
            OBJECT*     o = find( r.kind, r.name );
            std::optional<wxString> why;

            if( o && o->length && o->length->Set() )
                why = u8( WindowCheck( v, o->length, u ) );

            return actual( r.actual.routed ? shown( v, u ) : _( "unrouted" ), why );
        };
        s.cols.push_back( lenAct );
        s.cols.push_back( numCol( _( "Vias\nMax" ), field( &OBJECT::viaCount ), nullptr, noHint, true ) );

        COL viaAct;
        viaAct.title = _( "Vias\nActual" );
        viaAct.show = [this, actual]( const ROW& r ) -> CELL
        {
            if( r.kind == "class" || !r.hasActual )
                return CELL{ wxEmptyString, wxEmptyString, wxEmptyString, 2 };

            OBJECT*                 o = find( r.kind, r.name );
            std::optional<wxString> why;

            if( o && o->viaCount )
                why = r.actual.vias > *o->viaCount
                              ? wxString::Format( _( "%d vias, at most %d" ), r.actual.vias, (int) *o->viaCount )
                              : wxString();

            return actual( wxString::Format( wxS( "%d" ), r.actual.vias ), why );
        };
        s.cols.push_back( viaAct );

        COL phase = numCol( _( "Phase (P to N)\nTolerance" ), field( &OBJECT::phase ), phaseUnitOf, noHint );
        auto phaseSet = phase.set;
        phase.set = [this, phaseSet, phaseUnitOf]( const ROW& r, const wxString& t ) -> bool
        {
            std::string u = phaseUnitOf( r );

            if( !phaseSet( r, t ) )
                return false;

            obj( r.kind, r.name ).phaseUnit = u;
            return true;
        };
        s.cols.push_back( when( { "pair" }, phase, na ) );

        COL phaseAct;
        phaseAct.title = _( "Phase (P to N)\nActual" );
        phaseAct.show = [this, phaseUnitOf, actual]( const ROW& r ) -> CELL
        {
            CELL c;
            c.state = 1;

            if( r.kind != "pair" )
                return c;

            std::string             u = phaseUnitOf( r );
            double                  v = u == "ps" ? r.actual.phaseDelay : r.actual.phase;
            OBJECT*                 o = find( r.kind, r.name );
            std::optional<wxString> why;

            if( o && o->phase )
                why = v > *o->phase + 1e-6 ? wxString::Format( _( "%s apart, at most %s" ), shown( v, u ),
                                                               shown( *o->phase, u ) )
                                           : wxString();

            return actual( shown( v, u ), why );
        };
        s.cols.push_back( phaseAct );
        s.cols.push_back( numCol( _( "Current\nA" ), field( &OBJECT::current ), nullptr, noHint, false, true ) );
        s.cols.push_back( numCol( _( "Current\nRise (K)" ), field( &OBJECT::tempRise ), nullptr,
                                  []( const ROW& ) { return wxString( wxS( "10" ) ); }, false, true ) );

        COL curAct;
        curAct.title = _( "Current\nActual" );
        curAct.show = [this, actual]( const ROW& r ) -> CELL
        {
            OBJECT* o = find( r.kind, r.name );

            if( !o || !o->current )
                return CELL{ wxEmptyString, wxEmptyString, wxEmptyString, 2 };

            MODEL clean = PruneModel( m_model );

            if( !m_currentDone )
            {
                m_currentBad.clear();

                for( const HIT& h : CurrentMarkers( m_frame->GetBoard(), clean ) )
                    m_currentBad[h.net]++;

                m_currentDone = true;
            }

            const std::vector<std::string>& nets = r.kind == "class" ? m_actuals.names : r.nets;
            int  bad = 0, used = 0;

            for( const std::string& n : nets )
            {
                const OBJECT* g = CurrentFor( m_frame->GetBoard(), clean, n );

                if( g && g->kind == r.kind && g->name == r.name )
                {
                    used++;
                    bad += m_currentBad.count( n ) ? m_currentBad[n] : 0;
                }
            }

            if( !used )
                return CELL{ wxEmptyString, wxEmptyString, wxEmptyString, 2 };

            return actual( bad ? wxString::Format( _( "%d too small" ), bad ) : _( "OK" ),
                           bad ? wxString::Format( _( "%d tracks or vias cannot carry %s A (IPC-2221, %s K rise)" ), bad,
                                                   u8( JsNum( *o->current ) ),
                                                   u8( JsNum( o->tempRise ? *o->tempRise : 10 ) ) )
                               : wxString() );
        };
        s.cols.push_back( curAct );
        m_sheets.push_back( s );
    }

    // Topology
    {
        SHEET s;
        s.kinds = { "chain" };
        COL nets;
        nets.title = _( "Nets (through series parts)" );
        nets.show = [txt]( const ROW& r )
        {
            wxString t;

            for( size_t i = 0; i < r.actual.nets.size(); ++i )
                t << ( i ? wxS( " → " ) : wxS( "" ) ) << u8( r.actual.nets[i] );

            return txt( t );
        };
        s.cols.push_back( nets );
        COL terms;
        terms.title = _( "Terminals" );
        terms.show = [txt]( const ROW& r )
        {
            wxString t;

            for( size_t i = 0; i < r.actual.terminals.size(); ++i )
                t << ( i ? wxS( " → " ) : wxS( "" ) ) << u8( r.actual.terminals[i] );

            return txt( t.IsEmpty() ? wxString( wxS( "—" ) ) : t );
        };
        s.cols.push_back( terms );
        COL topo;
        topo.title = _( "Topology" );
        topo.show = [this, actual]( const ROW& r )
        {
            const std::string& st = r.actual.status;
            wxString           t = st == "OK"                 ? _( "Daisy chain" )
                                   : st == "NO_TERMINAL_PADS" ? _( "No terminal pads" )
                                   : st == "DISCONNECTED"     ? _( "Not connected" )
                                   : st == "CYCLE_DETECTED"   ? _( "Has a loop" )
                                                              : _( "Not routed" );
            OBJECT*            o = find( r.kind, r.name );
            std::optional<wxString> why;

            if( st == "OK" )
                why = wxString();
            else if( o && o->stub )
                why = _( "The chain is no path between its terminal pads, so its stubs cannot be measured" );

            return actual( t, why );
        };
        s.cols.push_back( topo );
        COL trunk;
        trunk.title = _( "Trunk" );
        trunk.show = [this]( const ROW& r )
        {
            return CELL{ r.actual.routed ? shown( r.actual.length, "mm" ) : _( "unrouted" ), wxEmptyString,
                         wxEmptyString, 2 };
        };
        s.cols.push_back( trunk );
        s.cols.push_back( numCol( _( "Stub\nMax" ), field( &OBJECT::stub ), nullptr, noHint ) );
        COL longest;
        longest.title = _( "Stub\nLongest" );
        longest.show = [this, actual]( const ROW& r )
        {
            OBJECT*                 o = find( r.kind, r.name );
            std::optional<wxString> why;

            if( o && o->stub && r.actual.status == "OK" )
                why = r.actual.maxStub > *o->stub + 1e-6 ? _( "Longer than the maximum stub" ) : wxString();

            return actual( r.actual.status == "OK" ? shown( r.actual.maxStub, "mm" ) : wxString( wxS( "—" ) ),
                           why );
        };
        s.cols.push_back( longest );
        m_sheets.push_back( s );
    }

    const wxString titles[] = { _( "Physical" ), _( "Spacing" ), _( "Electrical" ), _( "Topology" ) };

    for( size_t i = 0; i < m_sheets.size(); ++i )
    {
        SHEET&   s = m_sheets[i];
        WX_GRID* g = new WX_GRID( m_book, wxID_ANY );
        s.grid = g;
        g->CreateGrid( 0, (int) s.cols.size() );
        g->SetDefaultCellAlignment( wxALIGN_RIGHT, wxALIGN_CENTER );
        g->SetColLabelSize( FromDIP( 40 ) );
        g->SetRowLabelSize( FromDIP( 200 ) );
        g->SetRowLabelAlignment( wxALIGN_LEFT, wxALIGN_CENTER );
        g->DisableDragRowSize();

        for( size_t c = 0; c < s.cols.size(); ++c )
        {
            g->SetColLabelValue( (int) c, s.cols[c].title );
            int w = FromDIP( 104 );

            if( i == 3 && c < 2 )
                w = FromDIP( 260 );
            else if( i == 1 && c == 1 )
                w = FromDIP( 160 );
            else if( i == 3 && c == 2 )
                w = FromDIP( 130 );

            g->SetColSize( (int) c, w );
        }

        size_t idx = i;
        g->Bind( wxEVT_GRID_CELL_CHANGED,
                 [this, idx]( wxGridEvent& aEvent ) { onCellChanged( m_sheets[idx], aEvent.GetRow(), aEvent.GetCol() ); } );
        g->Bind( wxEVT_GRID_LABEL_LEFT_CLICK,
                 [this, idx]( wxGridEvent& aEvent )
                 {
                     SHEET& sh = m_sheets[idx];
                     int    r = aEvent.GetRow();

                     if( r >= 0 && r < (int) sh.rows.size() && sh.rows[r].kind.empty() )
                     {
                         const std::string& k = sh.rows[r].name;

                         if( m_collapsed.count( k ) )
                             m_collapsed.erase( k );
                         else
                             m_collapsed.insert( k );

                         fillAll();
                         return;
                     }

                     aEvent.Skip();
                 } );
        g->Bind( wxEVT_GRID_SELECT_CELL,
                 [this, idx]( wxGridEvent& aEvent )
                 {
                     SHEET& sh = m_sheets[idx];
                     int    r = aEvent.GetRow(), c = aEvent.GetCol();
                     m_why->SetLabel( r >= 0 && r < (int) sh.rows.size() && !sh.rows[r].kind.empty() && c >= 0
                                              ? sh.cols[c].show( sh.rows[r] ).why
                                              : wxString() );
                     aEvent.Skip();
                 } );
        g->Bind( wxEVT_GRID_LABEL_LEFT_DCLICK,
                 [this, idx]( wxGridEvent& aEvent )
                 {
                     // a row's copper selected on the board
                     SHEET& sh = m_sheets[idx];
                     int    r = aEvent.GetRow();

                     if( r < 0 || r >= (int) sh.rows.size() || sh.rows[r].kind.empty() || sh.rows[r].kind == "class" )
                         return;

                     EDA_ITEMS items;

                     for( BOARD_CONNECTED_ITEM* it : sh.rows[r].actual.items )
                         if( it->Type() != PCB_PAD_T )
                             items.push_back( it );

                     m_frame->GetToolManager()->RunAction( ACTIONS::selectionClear );

                     if( !items.empty() )
                     {
                         m_frame->GetToolManager()->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );
                         m_frame->FocusOnItem( static_cast<BOARD_ITEM*>( items.front() ) );
                     }
                 } );

        m_book->AddPage( g, titles[i] );
    }
}


void DIALOG_CONSTRAINT_MANAGER::fill( SHEET& s )
{
    WX_GRID* g = s.grid;
    g->ClearSelection();
    s.rows.clear();

    for( const auto& [kind, title] : sections() )
    {
        if( std::find( s.kinds.begin(), s.kinds.end(), kind ) == s.kinds.end() )
            continue;

        std::vector<ROW> all = rowsOf( kind ), list;

        for( const ROW& r : all )
        {
            bool match = m_filter.IsEmpty() || u8( r.label ).Lower().Contains( m_filter );

            for( const std::string& n : r.nets )
                match = match || u8( n ).Lower().Contains( m_filter );

            if( match && ( !m_onlySet || kind == "class" || find( kind, r.name ) ) )
                list.push_back( r );
        }

        bool collapsed = m_collapsed.count( kind ) && m_filter.IsEmpty();
        ROW  head;
        head.name = kind;
        head.label = s8( wxString::Format( wxS( "%s %s   %zu" ), collapsed ? wxS( "▸" ) : wxS( "▾" ), title,
                                           list.size() ) );
        s.rows.push_back( head );

        if( collapsed )
            continue;

        if( all.empty() )
        {
            ROW none;
            none.name = kind;
            none.label = s8( kind == "chain" ? _( "No net chains: make them in the schematic (Net Chain... on a series "
                                                  "part's net)." )
                             : kind == "pair" ? _( "No differential pairs: nets whose names end in P / N or + / -." )
                                              : _( "None" ) );
            none.kind = "";
            s.rows.push_back( none );
            continue;
        }

        for( ROW& r : list )
            s.rows.push_back( r );
    }

    int want = (int) s.rows.size();

    if( g->GetNumberRows() > want )
        g->DeleteRows( want, g->GetNumberRows() - want );
    else if( g->GetNumberRows() < want )
        g->AppendRows( want - g->GetNumberRows() );

    wxColour bench = wxSystemSettings::GetColour( wxSYS_COLOUR_BTNFACE );
    wxColour ink = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT );
    wxColour base = wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOW );
    wxFont   normal = g->GetDefaultCellFont(), bold = normal.Bold();

    for( int r = 0; r < want; ++r )
    {
        const ROW& row = s.rows[r];
        g->SetRowLabelValue( r, u8( row.label ) );

        for( int c = 0; c < (int) s.cols.size(); ++c )
        {
            g->SetCellRenderer( r, c, new wxGridCellStringRenderer() );
            g->SetCellFont( r, c, normal );
            g->SetCellTextColour( r, c, ink );
            g->SetCellBackgroundColour( r, c, base );
            g->SetCellAlignment( r, c, wxALIGN_RIGHT, wxALIGN_CENTER );

            if( row.kind.empty() )
            {
                g->SetCellValue( r, c, wxEmptyString );
                g->SetReadOnly( r, c );
                g->SetCellBackgroundColour( r, c, bench );
                continue;
            }

            CELL cell = s.cols[c].show( row );
            g->SetCellValue( r, c, cell.text );
            bool ro = !s.cols[c].set || cell.state != 0;
            g->SetReadOnly( r, c, ro );

            if( cell.state == 1 )
            {
                g->SetCellBackgroundColour( r, c, bench );
            }
            else if( cell.state == 0 )
            {
                if( !cell.text.IsEmpty() && s.cols[c].choices.empty() )
                {
                    g->SetCellTextColour( r, c, teal() );
                    g->SetCellFont( r, c, bold );
                }

                if( !cell.hint.IsEmpty() )
                    g->SetCellRenderer( r, c, new HINT_RENDERER( cell.hint ) );

                if( !s.cols[c].choices.empty() )
                {
                    wxArrayString choices;

                    for( const wxString& ch : s.cols[c].choices )
                        choices.Add( ch );

                    g->SetCellEditor( r, c, new wxGridCellChoiceEditor( choices ) );
                    g->SetCellAlignment( r, c, wxALIGN_LEFT, wxALIGN_CENTER );
                }
            }
            else if( cell.state == 3 )
            {
                g->SetCellTextColour( r, c, teal() );
            }
            else if( cell.state == 4 )
            {
                g->SetCellTextColour( r, c, red() );
                g->SetCellFont( r, c, bold );
            }
            else if( cell.state == 5 )
            {
                g->SetCellAlignment( r, c, wxALIGN_LEFT, wxALIGN_CENTER );
            }
            else
            {
                g->SetCellTextColour( r, c, wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
            }
        }
    }

    g->ForceRefresh();
}


void DIALOG_CONSTRAINT_MANAGER::fillAll()
{
    for( SHEET& s : m_sheets )
        fill( s );
}


void DIALOG_CONSTRAINT_MANAGER::onCellChanged( SHEET& s, int r, int c )
{
    if( r < 0 || r >= (int) s.rows.size() || c < 0 || c >= (int) s.cols.size() || !s.cols[c].set )
        return;

    ROW      row = s.rows[r];
    wxString text = s.grid->GetCellValue( r, c );

    if( !s.cols[c].set( row, text ) )
    {
        wxMessageBox( _( "Enter a value of zero or more." ), _( "Constraint Manager" ), wxOK | wxICON_WARNING, this );
        CallAfter( [this, &s]() { fill( s ); } );
        return;
    }

    touch();
    m_currentDone = false;
    CallAfter( [this]() { fillAll(); drawGroups(); } );
}


// ---------------------------------------------------------------- match groups

void DIALOG_CONSTRAINT_MANAGER::buildGroups( wxWindow* aParent )
{
    wxPanel*    page = new wxPanel( aParent );
    wxBoxSizer* row = new wxBoxSizer( wxHORIZONTAL );

    wxBoxSizer* left = new wxBoxSizer( wxVERTICAL );
    m_groupList = new wxListCtrl( page, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 300 ), -1 ),
                                  wxLC_REPORT | wxLC_SINGLE_SEL );
    m_groupList->AppendColumn( _( "Group" ), wxLIST_FORMAT_LEFT, FromDIP( 150 ) );
    m_groupList->AppendColumn( _( "Members" ), wxLIST_FORMAT_RIGHT, FromDIP( 60 ) );
    m_groupList->AppendColumn( _( "Status" ), wxLIST_FORMAT_LEFT, FromDIP( 80 ) );
    wxButton* add = new wxButton( page, wxID_ANY, _( "New Group..." ) );
    left->Add( m_groupList, 1, wxEXPAND | wxBOTTOM, 6 );
    left->Add( add, 0 );
    row->Add( left, 0, wxEXPAND | wxALL, 8 );

    wxBoxSizer*     right = new wxBoxSizer( wxVERTICAL );
    wxFlexGridSizer* form = new wxFlexGridSizer( 4, 4, 6 );
    form->AddGrowableCol( 1 );
    form->AddGrowableCol( 3 );
    m_gName = new wxTextCtrl( page, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize, wxTE_PROCESS_ENTER );
    m_gUnit = new wxChoice( page, wxID_ANY );
    m_gUnit->Append( wxString::Format( _( "Length (%s)" ), EDA_UNIT_UTILS::GetLabel( m_frame->GetUserUnits() ) ) );
    m_gUnit->Append( _( "Delay (ps)" ) );
    m_gTol = new wxTextCtrl( page, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize, wxTE_PROCESS_ENTER );
    m_gTarget = new wxChoice( page, wxID_ANY );
    m_gValue = new wxTextCtrl( page, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize, wxTE_PROCESS_ENTER );
    form->Add( new wxStaticText( page, wxID_ANY, _( "Name" ) ), 0, wxALIGN_CENTER_VERTICAL );
    form->Add( m_gName, 1, wxEXPAND );
    form->Add( new wxStaticText( page, wxID_ANY, _( "Match" ) ), 0, wxALIGN_CENTER_VERTICAL );
    form->Add( m_gUnit, 1, wxEXPAND );
    form->Add( new wxStaticText( page, wxID_ANY, _( "Tolerance (±)" ) ), 0, wxALIGN_CENTER_VERTICAL );
    form->Add( m_gTol, 1, wxEXPAND );
    form->Add( new wxStaticText( page, wxID_ANY, _( "Target" ) ), 0, wxALIGN_CENTER_VERTICAL );
    wxBoxSizer* tgt = new wxBoxSizer( wxHORIZONTAL );
    tgt->Add( m_gTarget, 3, wxRIGHT, 4 );
    tgt->Add( m_gValue, 2 );
    form->Add( tgt, 1, wxEXPAND );
    right->Add( form, 0, wxEXPAND | wxBOTTOM, 6 );

    m_memberList = new wxListCtrl( page, wxID_ANY, wxDefaultPosition, wxDefaultSize, wxLC_REPORT | wxLC_SINGLE_SEL );
    m_memberList->AppendColumn( _( "Member" ), wxLIST_FORMAT_LEFT, FromDIP( 220 ) );
    m_memberList->AppendColumn( _( "Net" ), wxLIST_FORMAT_LEFT, FromDIP( 160 ) );
    m_memberList->AppendColumn( _( "Actual" ), wxLIST_FORMAT_RIGHT, FromDIP( 110 ) );
    m_memberList->AppendColumn( _( "Delta" ), wxLIST_FORMAT_RIGHT, FromDIP( 100 ) );
    m_memberList->AppendColumn( _( "Status" ), wxLIST_FORMAT_LEFT, FromDIP( 90 ) );
    right->Add( m_memberList, 1, wxEXPAND | wxBOTTOM, 6 );

    wxBoxSizer* btns = new wxBoxSizer( wxHORIZONTAL );
    m_gMembers = new wxButton( page, wxID_ANY, _( "Members..." ) );
    m_gDelete = new wxButton( page, wxID_ANY, _( "Delete Group" ) );
    m_gTune = new wxButton( page, wxID_ANY, _( "Tune Group" ) );
    m_gTune->SetToolTip( _( "Add meanders to every member short of the target (pairs as pairs, then their phase); "
                            "one undo step" ) );
    btns->Add( m_gMembers, 0, wxRIGHT, 4 );
    btns->Add( m_gDelete, 0 );
    btns->AddStretchSpacer();
    btns->Add( m_gTune, 0 );
    right->Add( btns, 0, wxEXPAND | wxBOTTOM, 6 );
    m_gReport = new wxStaticText( page, wxID_ANY, wxEmptyString );
    right->Add( m_gReport, 0, wxEXPAND | wxBOTTOM, 6 );
    m_gNote = new wxStaticText( page, wxID_ANY, wxEmptyString );
    m_gNote->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    right->Add( m_gNote, 0, wxEXPAND );
    row->Add( right, 1, wxEXPAND | wxTOP | wxRIGHT | wxBOTTOM, 8 );
    page->SetSizer( row );
    m_book->AddPage( page, _( "Match Groups" ) );

    auto cur = [this]() -> ANALYSIS::CM::GROUP* { return m_curGroup < (int) m_model.groups.size() ? &m_model.groups[m_curGroup] : nullptr; };

    m_groupList->Bind( wxEVT_LIST_ITEM_SELECTED,
                       [this]( wxListEvent& aEvent )
                       {
                           if( m_drawing )
                               return;

                           m_curGroup = (int) aEvent.GetIndex();
                           CallAfter( [this]() { drawGroups(); } );
                       } );
    add->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { newGroup(); } );
    m_gName->Bind( wxEVT_KILL_FOCUS,
                   [this, cur]( wxFocusEvent& aEvent )
                   {
                       aEvent.Skip();
                       ANALYSIS::CM::GROUP* g = cur();

                       if( !g || m_drawing )
                           return;

                       std::string v = s8( m_gName->GetValue().Strip( wxString::both ) );
                       bool        taken = false;

                       for( const ANALYSIS::CM::GROUP& o : m_model.groups )
                           taken = taken || ( &o != g && o.name == v );

                       if( v.empty() || taken )
                       {
                           m_gName->ChangeValue( u8( g->name ) );
                           return;
                       }

                       if( v != g->name )
                       {
                           g->name = v;
                           touch();
                           CallAfter( [this]() { drawGroups(); } );
                       }
                   } );
    m_gUnit->Bind( wxEVT_CHOICE,
                   [this, cur]( wxCommandEvent& )
                   {
                       if( ANALYSIS::CM::GROUP* g = cur() )
                       {
                           g->unit = m_gUnit->GetSelection() == 1 ? "ps" : "mm";
                           touch();
                           drawGroups();
                       }
                   } );
    auto tolSet = [this, cur]()
    {
        ANALYSIS::CM::GROUP* g = cur();

        if( !g || m_drawing )
            return;

        bool                  bad = false;
        std::optional<double> v;
        wxString              t = m_gTol->GetValue();

        if( g->unit == "ps" )
        {
            double d = 0;
            t.Replace( wxS( "," ), wxS( "." ) );
            bad = !t.Strip( wxString::both ).ToCDouble( &d ) || d < 0;
            v = d;
        }
        else
        {
            v = parseLen( t, bad );
        }

        if( bad || !v )
            return;

        g->tolerance = *v;
        touch();
        CallAfter( [this]() { drawGroups(); } );
    };
    m_gTol->Bind( wxEVT_TEXT_ENTER, [tolSet]( wxCommandEvent& ) { tolSet(); } );
    m_gTol->Bind( wxEVT_KILL_FOCUS,
                  [tolSet]( wxFocusEvent& aEvent )
                  {
                      aEvent.Skip();
                      tolSet();
                  } );
    m_gTarget->Bind( wxEVT_CHOICE,
                     [this, cur]( wxCommandEvent& )
                     {
                         ANALYSIS::CM::GROUP* g = cur();

                         if( !g )
                             return;

                         int sel = m_gTarget->GetSelection();

                         if( sel == 0 )
                         {
                             g->targetKind.clear();
                         }
                         else if( sel == 1 )
                         {
                             GROUP_STATUS st = GroupStatus( m_frame->GetBoard(), m_actuals, PruneModel( m_model ), *g );
                             g->targetKind = "value";
                             g->targetValue = st.target;
                         }
                         else if( sel - 2 < (int) g->members.size() )
                         {
                             g->targetKind = "member";
                             g->targetName = g->members[sel - 2].name;
                         }

                         touch();
                         drawGroups();
                     } );
    auto valSet = [this, cur]()
    {
        ANALYSIS::CM::GROUP* g = cur();

        if( !g || m_drawing || g->targetKind != "value" )
            return;

        bool                  bad = false;
        std::optional<double> v;
        wxString              t = m_gValue->GetValue();

        if( g->unit == "ps" )
        {
            double d = 0;
            t.Replace( wxS( "," ), wxS( "." ) );
            bad = !t.Strip( wxString::both ).ToCDouble( &d );
            v = d;
        }
        else
        {
            v = parseLen( t, bad );
        }

        if( bad || !v || !( *v > 0 ) )
            return;

        g->targetValue = *v;
        touch();
        CallAfter( [this]() { drawGroups(); } );
    };
    m_gValue->Bind( wxEVT_TEXT_ENTER, [valSet]( wxCommandEvent& ) { valSet(); } );
    m_gValue->Bind( wxEVT_KILL_FOCUS,
                    [valSet]( wxFocusEvent& aEvent )
                    {
                        aEvent.Skip();
                        valSet();
                    } );
    m_gMembers->Bind( wxEVT_BUTTON,
                      [this, cur]( wxCommandEvent& )
                      {
                          if( ANALYSIS::CM::GROUP* g = cur() )
                              pickMembers( *g );
                      } );
    m_gDelete->Bind( wxEVT_BUTTON,
                     [this]( wxCommandEvent& )
                     {
                         if( m_curGroup < (int) m_model.groups.size() )
                         {
                             m_model.groups.erase( m_model.groups.begin() + m_curGroup );
                             touch();
                             drawGroups();
                             fillAll();
                         }
                     } );
    m_gTune->Bind( wxEVT_BUTTON,
                   [this, cur]( wxCommandEvent& )
                   {
                       ANALYSIS::CM::GROUP*       g = cur();
                       TOOL_ACTION* tune = m_frame->GetToolManager()->GetActionManager()->FindAction(
                               "pcbnew.RoutePlans.tuneMatchGroup" );

                       if( !g || !tune )
                           return;

                       // the tuner reads the saved model, so the dialog's edits are saved first
                       if( m_dirty && !save() )
                           return;

                       ANALYSIS::CM::g_tuneGroupRequest = g->name;
                       m_frame->GetToolManager()->RunAction( *tune );
                       Remeasure();
                       m_gReport->SetLabel( wxString::FromUTF8( ANALYSIS::CM::g_tuneReport ) );
                       m_gReport->Wrap( m_gReport->GetParent()->GetClientSize().x / 2 );
                       Layout();
                   } );
}


void DIALOG_CONSTRAINT_MANAGER::drawGroups()
{
    m_drawing = true;
    std::vector<ANALYSIS::CM::GROUP>& groups = m_model.groups;

    if( m_curGroup >= (int) groups.size() )
        m_curGroup = std::max( 0, (int) groups.size() - 1 );

    MODEL clean = PruneModel( m_model );
    m_groupList->DeleteAllItems();

    auto statusOf = [&]( const ANALYSIS::CM::GROUP& g ) -> std::optional<GROUP_STATUS>
    {
        for( const ANALYSIS::CM::GROUP& c : clean.groups )
            if( c.name == g.name )
                return GroupStatus( m_frame->GetBoard(), m_actuals, clean, c );

        return std::nullopt;
    };

    for( size_t i = 0; i < groups.size(); ++i )
    {
        std::optional<GROUP_STATUS> st = statusOf( groups[i] );
        long                        k = m_groupList->InsertItem( (long) i, u8( groups[i].name ) );
        m_groupList->SetItem( k, 1, wxString::Format( wxS( "%zu" ), groups[i].members.size() ) );

        if( st )
        {
            int out = (int) st->missing.size();

            for( const GROUP_ENTRY& e : st->entries )
                out += e.ok ? 0 : 1;

            m_groupList->SetItem( k, 2, st->ok ? _( "matched" ) : wxString::Format( _( "%d out" ), out ) );
            m_groupList->SetItemTextColour( k, st->ok ? teal() : red() );
        }
    }

    if( !groups.empty() )
        m_groupList->SetItemState( m_curGroup, wxLIST_STATE_SELECTED, wxLIST_STATE_SELECTED );

    ANALYSIS::CM::GROUP* g = groups.empty() ? nullptr : &groups[m_curGroup];

    for( wxWindow* w : std::vector<wxWindow*>{ m_gName, m_gUnit, m_gTol, m_gTarget, m_gMembers, m_gDelete } )
        w->Enable( g != nullptr );

    m_memberList->DeleteAllItems();
    m_gTarget->Clear();

    auto memberLabel = []( const MEMBER& m )
    {
        return m.kind == "pair" ? u8( PairLabel( m.name ) ) + _( " (pair)" )
               : m.kind == "chain" ? u8( m.name ) + _( " (chain)" )
                                   : u8( m.name );
    };

    if( !g )
    {
        m_gName->ChangeValue( wxEmptyString );
        m_gTol->ChangeValue( wxEmptyString );
        m_gValue->ChangeValue( wxEmptyString );
        m_gValue->Enable( false );
        m_gTune->Enable( false );
        m_gNote->SetLabel( _( "A match group holds nets, pairs and chains whose lengths (or delays) must agree within a "
                              "tolerance: a memory bus, a parallel interface. Select their tracks on the board and "
                              "press New Group..., or pick the members by name." ) );
        m_gNote->Wrap( FromDIP( 700 ) );
        m_drawing = false;
        return;
    }

    std::optional<GROUP_STATUS> st = statusOf( *g );
    m_gName->ChangeValue( u8( g->name ) );
    m_gUnit->SetSelection( g->unit == "ps" ? 1 : 0 );
    m_gTol->ChangeValue( valText( g->tolerance, g->unit ) );
    m_gTarget->Append( _( "The longest member" ) );
    m_gTarget->Append( _( "A value" ) );
    int sel = 0;

    for( size_t i = 0; i < g->members.size(); ++i )
    {
        m_gTarget->Append( memberLabel( g->members[i] ) );

        if( g->targetKind == "member" && g->members[i].name == g->targetName && sel == 0 )
            sel = (int) i + 2;
    }

    if( g->targetKind == "value" )
        sel = 1;

    m_gTarget->SetSelection( sel );
    m_gValue->ChangeValue( g->targetKind == "value" ? valText( g->targetValue, g->unit ) : wxString() );
    m_gValue->Enable( g->targetKind == "value" );

    if( st )
    {
        for( const GROUP_ENTRY& e : st->entries )
        {
            long k = m_memberList->InsertItem( m_memberList->GetItemCount(), memberLabel( e.member ) );
            m_memberList->SetItem( k, 1, u8( e.label ) );
            m_memberList->SetItem( k, 2, shown( e.value, g->unit ) );
            m_memberList->SetItem( k, 3,
                                   ( e.delta >= 0 ? wxS( "+" ) : wxS( "" ) )
                                           + ( g->unit == "ps" ? wxString::Format( wxS( "%.2f ps" ), e.delta )
                                                               : len( std::round( e.delta * 1e4 ) / 1e4 ) + wxS( " " )
                                                                         + EDA_UNIT_UTILS::GetLabel( m_frame->GetUserUnits() ) ) );
            m_memberList->SetItem( k, 4, e.ok ? _( "OK" ) : e.delta > 0 ? _( "Too long" ) : _( "Too short" ) );
            m_memberList->SetItemTextColour( k, e.ok ? wxSystemSettings::GetColour( wxSYS_COLOUR_WINDOWTEXT ) : red() );
        }

        for( const std::string& m : st->missing )
        {
            long k = m_memberList->InsertItem( m_memberList->GetItemCount(), u8( m ) );
            m_memberList->SetItem( k, 1, _( "not routed or not on the board" ) );
        }
    }

    bool canTune = m_frame->GetToolManager()->GetActionManager()->FindAction( "pcbnew.RoutePlans.tuneMatchGroup" );
    m_gTune->Enable( !g->members.empty() && canTune );
    m_gNote->SetLabel( st && !st->native
                               ? _( "Checked by Junction's DRC (a chain, a named target or a fixed value is not a KiCad "
                                    "skew rule)." )
                               : _( "Written as a KiCad skew rule: stock KiCad's DRC checks it too." ) );
    m_gNote->Wrap( FromDIP( 700 ) );
    m_drawing = false;
}


void DIALOG_CONSTRAINT_MANAGER::newGroup()
{
    std::set<std::string> sel;

    for( EDA_ITEM* it : m_frame->GetCurrentSelection() )
    {
        if( BOARD_CONNECTED_ITEM* c = dynamic_cast<BOARD_CONNECTED_ITEM*>( it ) )
        {
            if( c->GetNetCode() > 0 )
                sel.insert( s8( c->GetNetname() ) );
        }
    }

    std::vector<ANALYSIS::CM::GROUP>& groups = m_model.groups;
    std::string         name = "Group " + std::to_string( groups.size() + 1 );

    auto taken = [&]( const std::string& n )
    {
        return std::any_of( groups.begin(), groups.end(), [&]( const ANALYSIS::CM::GROUP& g ) { return g.name == n; } );
    };

    while( taken( name ) )
        name += "'";

    ANALYSIS::CM::GROUP g;
    g.name = name;
    g.tolerance = 0.5;

    for( const auto& [p, a] : m_actuals.pairs )
    {
        if( sel.count( p.P ) || sel.count( p.N ) )
        {
            g.members.push_back( { "pair", PairName( p ) } );
            sel.erase( p.P );
            sel.erase( p.N );
        }
    }

    for( const std::string& n : sel )
    {
        if( std::binary_search( m_actuals.names.begin(), m_actuals.names.end(), n ) )
            g.members.push_back( { "net", n } );
    }

    groups.push_back( g );
    m_curGroup = (int) groups.size() - 1;
    touch();
    drawGroups();

    if( g.members.empty() )
        pickMembers( groups[m_curGroup] );
}


void DIALOG_CONSTRAINT_MANAGER::pickMembers( ANALYSIS::CM::GROUP& aGroup )
{
    DIALOG_SHIM dlg( this, wxID_ANY, wxString::Format( _( "Members of %s" ), u8( aGroup.name ) ), wxDefaultPosition,
                     wxDefaultSize, wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER );
    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* note = new wxStaticText(
            &dlg, wxID_ANY,
            _( "Press Enter in the pattern box to tick the names it matches (* any text, ? one character). A pair's "
               "member is the pair as a whole, a chain's the whole chain through its series parts." ) );
    note->Wrap( FromDIP( 500 ) );
    wxTextCtrl* pat = new wxTextCtrl( &dlg, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize,
                                      wxTE_PROCESS_ENTER );
    pat->SetHint( _( "Tick by pattern: DQ* or DDR_DQ?" ) );
    wxCheckListBox* list = new wxCheckListBox( &dlg, wxID_ANY, wxDefaultPosition, wxSize( FromDIP( 500 ), FromDIP( 420 ) ) );

    std::vector<std::pair<MEMBER, std::string>> entries;   // the member and the name a pattern matches

    for( const auto& [p, a] : m_actuals.pairs )
    {
        std::string n = PairName( p );
        entries.push_back( { { "pair", n }, PairLabel( n ) } );
        list->Append( wxString::Format( _( "Pair %s  (%s, %s)" ), u8( PairLabel( n ) ), u8( p.P ), u8( p.N ) ) );
    }

    for( const auto& [c, a] : m_actuals.chains )
    {
        wxString nets;

        for( size_t i = 0; i < a.nets.size(); ++i )
            nets << ( i ? wxS( ", " ) : wxS( "" ) ) << u8( a.nets[i] );

        entries.push_back( { { "chain", c }, c } );
        list->Append( wxString::Format( _( "Chain %s  (%s)" ), u8( c ), nets ) );
    }

    for( const std::string& n : m_actuals.names )
    {
        entries.push_back( { { "net", n }, n } );
        list->Append( u8( n ) );
    }

    for( size_t i = 0; i < entries.size(); ++i )
    {
        for( const MEMBER& m : aGroup.members )
            if( m.kind == entries[i].first.kind && m.name == entries[i].first.name )
                list->Check( (unsigned) i );
    }

    pat->Bind( wxEVT_TEXT_ENTER,
               [&]( wxCommandEvent& )
               {
                   std::string p = s8( pat->GetValue().Strip( wxString::both ) );

                   if( p.empty() )
                       return;

                   std::regex re = globRegex( p );

                   for( size_t i = 0; i < entries.size(); ++i )
                       if( std::regex_match( entries[i].second, re ) )
                           list->Check( (unsigned) i );
               } );

    outer->Add( note, 0, wxEXPAND | wxALL, 8 );
    outer->Add( pat, 0, wxEXPAND | wxLEFT | wxRIGHT, 8 );
    outer->Add( list, 1, wxEXPAND | wxALL, 8 );
    wxStdDialogButtonSizer* buttons = new wxStdDialogButtonSizer();
    buttons->AddButton( new wxButton( &dlg, wxID_OK ) );
    buttons->AddButton( new wxButton( &dlg, wxID_CANCEL ) );
    buttons->Realize();
    outer->Add( buttons, 0, wxEXPAND | wxALL, 8 );
    dlg.SetSizerAndFit( outer );
    dlg.Centre();

    if( dlg.ShowModal() != wxID_OK )
        return;

    aGroup.members.clear();

    for( size_t i = 0; i < entries.size(); ++i )
        if( list->IsChecked( (unsigned) i ) )
            aGroup.members.push_back( entries[i].first );

    touch();
    drawGroups();
}


// ---------------------------------------------------------------- saving

bool DIALOG_CONSTRAINT_MANAGER::save()
{
    for( SHEET& s : m_sheets )
        s.grid->CommitPendingChanges();

    bool        ok = true;
    std::string text = WithModel( m_dru, PruneModel( m_model ) );

    if( text != m_dru )
    {
        wxString error;

        if( ANALYSIS::WriteRulesFile( m_frame, text, error ) )
        {
            m_dru = text;
        }
        else
        {
            wxMessageBox( error, _( "Constraint Manager" ), wxOK | wxICON_ERROR, this );
            ok = false;
        }
    }

    if( m_classes != m_classesWas )
    {
        std::shared_ptr<NET_SETTINGS> ns = m_frame->Prj().GetProjectFile().NetSettings();

        for( const auto& [name, values] : m_classes )
        {
            std::shared_ptr<NETCLASS> nc = name == "Default" ? ns->GetDefaultNetclass()
                                                             : ns->GetNetclasses().at( u8( name ) );

            for( const auto& [key, v] : values )
            {
                if( key == "track_width" )
                    nc->SetTrackWidth( v );
                else if( key == "clearance" )
                    nc->SetClearance( v );
                else if( key == "via_diameter" )
                    nc->SetViaDiameter( v );
                else if( key == "via_drill" )
                    nc->SetViaDrill( v );
                else if( key == "diff_pair_gap" )
                    nc->SetDiffPairGap( v );
            }
        }

        ns->RecomputeEffectiveNetclasses();
        m_frame->GetBoard()->SynchronizeNetsAndNetClasses( false );

        if( m_frame->GetSettingsManager()->SaveProject() )
        {
            m_classesWas = m_classes;
            m_frame->OnModify();
        }
        else
        {
            wxMessageBox( _( "The net classes were not saved: the project file cannot be written." ),
                          _( "Constraint Manager" ), wxOK | wxICON_ERROR, this );
            ok = false;
        }
    }

    if( ok )
        m_dirty = false;

    m_frame->SetStatusText( ok ? _( "Constraint Manager: saved" ) : _( "Constraint Manager: could not save every change" ) );
    return ok;
}
