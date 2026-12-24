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

#include <datasheet/dialog_datasheet_part.h>

#include <datasheet/datasheet_part.h>
#include <datasheet/ipc7351.h>

#include <kiway.h>
#include <pgm_base.h>
#include <libraries/library_manager.h>
#include <libraries/library_table.h>
#include <widgets/footprint_preview_widget.h>
#include <widgets/wx_grid.h>

#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/ffile.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/notebook.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/splitter.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>
#include <wx/utils.h>

using json = nlohmann::json;

namespace
{

// KiCad's electrical types: the file's word and the name the pin properties dialog shows
const std::vector<std::pair<const char*, wxString>>& pinTypes()
{
    static const std::vector<std::pair<const char*, wxString>> types = {
        { "input", _( "Input" ) },
        { "output", _( "Output" ) },
        { "bidirectional", _( "Bidirectional" ) },
        { "tri_state", _( "Tri-state" ) },
        { "passive", _( "Passive" ) },
        { "free", _( "Free" ) },
        { "unspecified", _( "Unspecified" ) },
        { "power_in", _( "Power input" ) },
        { "power_out", _( "Power output" ) },
        { "open_collector", _( "Open collector" ) },
        { "open_emitter", _( "Open emitter" ) },
        { "no_connect", _( "Unconnected" ) }
    };

    return types;
}

wxString typeName( const std::string& aToken )
{
    for( const auto& [k, n] : pinTypes() )
        if( aToken == k )
            return n;

    return _( "Passive" );
}

std::string typeToken( const wxString& aName )
{
    for( const auto& [k, n] : pinTypes() )
        if( aName == n )
            return k;

    return "passive";
}

wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}

std::string s8( const wxString& s )
{
    return std::string( s.ToUTF8() );
}

wxString fmtDim( const json& aDim, const char* aKey )
{
    if( !aDim.contains( aKey ) || !aDim[aKey].is_number() )
        return wxEmptyString;

    return u8( DATASHEET::JsNum( std::round( aDim[aKey].get<double>() * 10000 ) / 10000 ) );
}

} // namespace


DIALOG_DATASHEET_PART::DIALOG_DATASHEET_PART( wxWindow* aParent, DATASHEET_PART_HOST aHost ) :
        DIALOG_SHIM( aParent, wxID_ANY,
                     aHost.footprintEditor ? _( "New Footprint from Datasheet" ) : _( "New Symbol from Datasheet" ),
                     wxDefaultPosition, wxDefaultSize, wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
        m_host( std::move( aHost ) )
{
    wxBoxSizer* outer = new wxBoxSizer( wxVERTICAL );

    // the datasheet
    wxBoxSizer* fileRow = new wxBoxSizer( wxHORIZONTAL );
    fileRow->Add( new wxStaticText( this, wxID_ANY, _( "Datasheet:" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 5 );
    m_file = new wxTextCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition, wxDefaultSize, wxTE_READONLY );
    fileRow->Add( m_file, 1, wxALIGN_CENTER_VERTICAL | wxRIGHT, 5 );
    m_browse = new wxButton( this, wxID_ANY, _( "Browse..." ) );
    m_browse->SetToolTip( _( "Choose the part's datasheet (PDF)" ) );
    fileRow->Add( m_browse, 0, wxALIGN_CENTER_VERTICAL );
    outer->Add( fileRow, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 10 );

    m_summary = new wxStaticText( this, wxID_ANY, _( "Choose a datasheet: its pin table and package drawing are read "
                                                     "into the symbol and the footprint, for you to check." ) );
    m_summary->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    outer->Add( m_summary, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 10 );

    // the part
    wxFlexGridSizer* form = new wxFlexGridSizer( 0, 4, 5, 5 );
    form->AddGrowableCol( 1 );
    form->AddGrowableCol( 3 );
    auto label = [&]( const wxString& aText )
    {
        form->Add( new wxStaticText( this, wxID_ANY, aText ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 5 );
    };

    label( _( "Package:" ) );
    m_package = new wxChoice( this, wxID_ANY );
    m_package->SetToolTip( _( "The packages the datasheet names; those with a dimension table first" ) );
    form->Add( m_package, 0, wxEXPAND );
    label( _( "Pin list:" ) );
    m_pinSet = new wxChoice( this, wxID_ANY );
    m_pinSet->SetToolTip( _( "The pin-number columns of the datasheet's pin tables, and pinout drawings" ) );
    form->Add( m_pinSet, 0, wxEXPAND );

    label( _( "Symbol name:" ) );
    m_name = new wxTextCtrl( this, wxID_ANY );
    form->Add( m_name, 0, wxEXPAND );
    label( _( "Reference:" ) );
    m_reference = new wxTextCtrl( this, wxID_ANY, wxS( "U" ) );
    form->Add( m_reference, 0, wxEXPAND );

    label( _( "Footprint wizard:" ) );
    m_wizard = new wxChoice( this, wxID_ANY );
    m_wizard->Append( _( "(no footprint)" ) );
    m_wizardIds.push_back( "" );

    for( const DATASHEET::IPC_WIZARD& w : DATASHEET::IpcWizards() )
    {
        m_wizard->Append( u8( w.name ) );
        m_wizardIds.push_back( w.id );
    }

    m_wizard->SetSelection( 0 );
    form->Add( m_wizard, 0, wxEXPAND );
    label( _( "Footprint name:" ) );
    m_fpName = new wxTextCtrl( this, wxID_ANY );
    form->Add( m_fpName, 0, wxEXPAND );

    label( _( "Description:" ) );
    m_description = new wxTextCtrl( this, wxID_ANY );
    form->Add( m_description, 0, wxEXPAND );
    form->AddSpacer( 0 );
    form->AddSpacer( 0 );
    outer->Add( form, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 10 );

    // the tables beside the previews
    wxBoxSizer* middle = new wxBoxSizer( wxHORIZONTAL );
    m_book = new wxNotebook( this, wxID_ANY );

    auto makeGrid = [&]( const std::vector<wxString>& aCols, const std::vector<int>& aWidths )
    {
        WX_GRID* g = new WX_GRID( m_book, wxID_ANY );
        g->CreateGrid( 0, (int) aCols.size() );
        g->SetRowLabelSize( 0 );
        g->EnableDragRowSize( false );

        for( size_t i = 0; i < aCols.size(); i++ )
        {
            g->SetColLabelValue( (int) i, aCols[i] );
            g->SetColSize( (int) i, FromDIP( aWidths[i] ) );
        }

        return g;
    };

    m_pins = makeGrid( { _( "Number" ), _( "Name" ), _( "Electrical Type" ), _( "Datasheet Type" ) },
                       { 70, 170, 130, 110 } );
    m_values = makeGrid( { _( "Parameter" ), _( "Value" ), _( "Units" ), _( "Source" ) }, { 170, 120, 70, 300 } );
    m_dims = makeGrid( { _( "Dimension" ), _( "Min" ), _( "Nom" ), _( "Max" ) }, { 90, 80, 80, 80 } );
    m_dims->EnableEditing( false );
    m_book->AddPage( m_pins, _( "Pins" ) );
    m_book->AddPage( m_values, _( "Footprint" ) );
    m_book->AddPage( m_dims, _( "Datasheet Dimensions" ) );
    m_book->SetMinSize( FromDIP( wxSize( 520, 420 ) ) );
    middle->Add( m_book, 1, wxEXPAND | wxRIGHT, 8 );

    wxBoxSizer* previews = new wxBoxSizer( wxVERTICAL );

    if( m_host.makeSymbolPreview )
    {
        m_symbolPreview = m_host.makeSymbolPreview( this );

        if( m_symbolPreview )
        {
            m_symbolPreview->SetMinSize( FromDIP( wxSize( 360, 240 ) ) );
            previews->Add( m_symbolPreview, 1, wxEXPAND | wxBOTTOM, 6 );
        }
    }

    if( m_host.kiway )
    {
        m_fpPreview = new FOOTPRINT_PREVIEW_WIDGET( this, *m_host.kiway );
        m_fpPreview->SetMinSize( FromDIP( wxSize( 360, 240 ) ) );
        previews->Add( m_fpPreview, 1, wxEXPAND );
    }

    middle->Add( previews, 1, wxEXPAND );
    outer->Add( middle, 1, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 10 );

    m_messages = new wxStaticText( this, wxID_ANY, wxEmptyString );
    outer->Add( m_messages, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 10 );

    // the other half: the footprint into a library (symbol editor), the symbol to a file (footprint editor)
    wxBoxSizer* other = new wxBoxSizer( wxHORIZONTAL );

    if( !m_host.footprintEditor )
    {
        m_saveOther = new wxCheckBox( this, wxID_ANY, _( "Also save the footprint in library:" ) );
        other->Add( m_saveOther, 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 5 );
        m_fpLib = new wxChoice( this, wxID_ANY );
        other->Add( m_fpLib, 1, wxALIGN_CENTER_VERTICAL );

        // footprint libraries this computer can write: KiCad .pretty folders
        for( LIBRARY_TABLE_ROW* row : Pgm().GetLibraryManager().Rows( LIBRARY_TABLE_TYPE::FOOTPRINT ) )
        {
            wxString path = LIBRARY_MANAGER::GetFullURI( row, true );

            if( row->Type() != wxS( "KiCad" ) || !wxFileName::DirExists( path ) || !wxFileName::IsDirWritable( path ) )
                continue;

            m_fpLibs.push_back( { row->Nickname(), path } );
            m_fpLib->Append( row->Nickname() );
        }

        if( m_fpLibs.empty() )
        {
            m_saveOther->Enable( false );
            m_fpLib->Enable( false );
        }
        else
        {
            m_fpLib->SetSelection( 0 );
        }
    }
    else
    {
        m_saveOther = new wxCheckBox( this, wxID_ANY, _( "Also save the symbol to a symbol library file" ) );
        other->Add( m_saveOther, 0, wxALIGN_CENTER_VERTICAL );
    }

    outer->Add( other, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, 10 );

    wxStdDialogButtonSizer* buttons = new wxStdDialogButtonSizer();
    buttons->AddButton( new wxButton( this, wxID_OK ) );
    buttons->AddButton( new wxButton( this, wxID_CANCEL ) );
    buttons->Realize();
    outer->Add( buttons, 0, wxEXPAND | wxALL, 10 );

    SetSizer( outer );
    SetupStandardButtons( { { wxID_OK, m_host.footprintEditor ? _( "Create Footprint" ) : _( "Create Symbol" ) } } );

    m_browse->Bind( wxEVT_BUTTON, &DIALOG_DATASHEET_PART::onBrowse, this );
    m_package->Bind( wxEVT_CHOICE, &DIALOG_DATASHEET_PART::onPackage, this );
    m_pinSet->Bind( wxEVT_CHOICE, &DIALOG_DATASHEET_PART::onPinSet, this );
    m_wizard->Bind( wxEVT_CHOICE, &DIALOG_DATASHEET_PART::onWizard, this );
    m_pins->Bind( wxEVT_GRID_CELL_CHANGED, &DIALOG_DATASHEET_PART::onGridChanged, this );
    m_values->Bind( wxEVT_GRID_CELL_CHANGED, &DIALOG_DATASHEET_PART::onGridChanged, this );

    for( wxTextCtrl* t : { m_name, m_reference, m_fpName, m_description } )
        t->Bind( wxEVT_TEXT, &DIALOG_DATASHEET_PART::onTextChanged, this );

    finishDialogSettings();
}


void DIALOG_DATASHEET_PART::onBrowse( wxCommandEvent& aEvent )
{
    wxFileDialog dlg( this, _( "Choose the Datasheet" ), wxEmptyString, wxEmptyString,
                      _( "PDF files" ) + wxS( " (*.pdf)|*.pdf;*.PDF" ), wxFD_OPEN | wxFD_FILE_MUST_EXIST );

    if( dlg.ShowModal() != wxID_OK )
        return;

    ReadDatasheet( dlg.GetPath() );
}


bool DIALOG_DATASHEET_PART::ReadDatasheet( const wxString& aPath )
{
    wxFFile f( aPath, wxS( "rb" ) );
    std::string bytes;

    if( f.IsOpened() )
    {
        bytes.resize( f.Length() );

        if( f.Read( bytes.data(), bytes.size() ) != bytes.size() )
            bytes.clear();
    }

    m_file->SetValue( aPath );

    if( bytes.empty() )
    {
        m_summary->SetLabel( _( "The file could not be read." ) );
        return false;
    }

    wxBusyCursor busy;
    m_info = DATASHEET::DatasheetPartJson( { { "op", "read" } }, bytes );

    if( m_info.contains( "error" ) )
    {
        m_summary->SetLabel( wxString::Format( _( "This PDF could not be read: %s" ), u8( m_info["error"].get<std::string>() ) ) );
        m_info = json();
        return false;
    }

    int packages = (int) m_info["packages"].size(), sets = (int) m_info["pinSets"].size();
    wxString part = u8( m_info.value( "part", std::string() ) );
    m_summary->SetLabel( wxString::Format( _( "%s: %d pages, %d packages, %d pin lists found. Values the datasheet "
                                              "does not give are marked estimated: check them against its drawing." ),
                                           part.IsEmpty() ? wxFileName( aPath ).GetName() : part,
                                           m_info.value( "pageCount", 0 ), packages, sets ) );
    m_summary->Wrap( GetClientSize().x - FromDIP( 20 ) );

    m_filling = true;
    m_name->SetValue( part.IsEmpty() ? wxFileName( aPath ).GetName() : part );
    m_filling = false;
    fillPackages();
    return true;
}


void DIALOG_DATASHEET_PART::fillPackages()
{
    m_filling = true;
    m_package->Clear();
    m_pinSet->Clear();

    for( const json& p : m_info["packages"] )
    {
        wxString text = u8( p["name"].get<std::string>() );

        if( p.value( "dimsPage", 0 ) )
            text += wxString::Format( _( " (dimensions, page %d)" ), p["dimsPage"].get<int>() );

        m_package->Append( text );
    }

    m_package->Append( _( "(other: choose the footprint wizard)" ) );

    for( const json& s : m_info["pinSets"] )
    {
        m_pinSet->Append( wxString::Format( wxS( "%s: %d pins (%s)" ), u8( s["label"].get<std::string>() ),
                                            (int) s["pins"].size(), u8( s["source"].get<std::string>() ) ) );
    }

    m_pinSet->Append( _( "(none)" ) );
    int pkg = m_info.value( "package", -1 );
    m_package->SetSelection( pkg >= 0 ? pkg : (int) m_info["packages"].size() );
    m_filling = false;

    wxCommandEvent dummy;
    onPackage( dummy );
}


void DIALOG_DATASHEET_PART::onPackage( wxCommandEvent& aEvent )
{
    if( m_info.is_null() )
        return;

    int         pkg = m_package->GetSelection();
    const json& packages = m_info["packages"];
    int         set = m_info.value( "pinSet", -1 );

    m_extra = json::object();
    m_filling = true;

    if( pkg >= 0 && pkg < (int) packages.size() )
    {
        const json& p = packages[pkg];

        if( p.value( "pinSet", -1 ) >= 0 )
            set = p["pinSet"];

        if( p.contains( "proposal" ) )
        {
            const json& q = p["proposal"];
            m_extra = q.value( "extra", json::object() );
            fillWizard( q["wizard"], q["values"], q["estimated"] );
            m_fpName->SetValue( u8( q.value( "footprintName", std::string() ) ) );
        }
        else
        {
            fillWizard( "", json::object(), json::array() );
        }

        fillDims( pkg );
    }
    else
    {
        fillDims( -1 );
    }

    m_pinSet->SetSelection( set >= 0 ? set : (int) m_info["pinSets"].size() );
    fillPins( set );
    m_filling = false;
    rebuild();
}


void DIALOG_DATASHEET_PART::onPinSet( wxCommandEvent& aEvent )
{
    int set = m_pinSet->GetSelection();
    m_filling = true;
    fillPins( set < (int) m_info["pinSets"].size() ? set : -1 );
    m_filling = false;
    rebuild();
}


void DIALOG_DATASHEET_PART::onWizard( wxCommandEvent& aEvent )
{
    int i = m_wizard->GetSelection();
    m_filling = true;
    fillWizard( i > 0 ? m_wizardIds[i] : std::string(), json::object(), json::array() );
    m_filling = false;
    rebuild();
}


void DIALOG_DATASHEET_PART::fillPins( int aSet )
{
    if( m_pins->GetNumberRows() )
        m_pins->DeleteRows( 0, m_pins->GetNumberRows() );

    if( aSet < 0 || m_info.is_null() || aSet >= (int) m_info["pinSets"].size() )
        return;

    wxArrayString names;

    for( const auto& [k, n] : pinTypes() )
        names.Add( n );

    const json& pins = m_info["pinSets"][aSet]["pins"];
    m_pins->AppendRows( (int) pins.size() );

    for( int r = 0; r < (int) pins.size(); r++ )
    {
        const json& p = pins[r];
        m_pins->SetCellValue( r, 0, u8( p.value( "number", std::string() ) ) );
        m_pins->SetCellValue( r, 1, u8( p.value( "name", std::string() ) ) );
        m_pins->SetCellValue( r, 2, typeName( p.value( "etype", std::string() ) ) );
        m_pins->SetCellEditor( r, 2, new wxGridCellChoiceEditor( names ) );
        m_pins->SetCellValue( r, 3, u8( p.value( "type", std::string() ) ) );
        m_pins->SetReadOnly( r, 3 );
    }
}


void DIALOG_DATASHEET_PART::fillWizard( const std::string& aWizard, const json& aValues, const json& aEstimated )
{
    if( m_values->GetNumberRows() )
        m_values->DeleteRows( 0, m_values->GetNumberRows() );

    int sel = 0;

    for( size_t i = 0; i < m_wizardIds.size(); i++ )
        if( m_wizardIds[i] == aWizard && !aWizard.empty() )
            sel = (int) i;

    m_wizard->SetSelection( sel );

    if( !sel )
        return;

    // the wizard's parameters, then the ones the datasheet adds (an oblong body, an exposed pad's other side)
    std::vector<DATASHEET::IPC_PARAM> params;

    for( const DATASHEET::IPC_WIZARD& w : DATASHEET::IpcWizards() )
        if( w.id == aWizard )
            for( const DATASHEET::IPC_PAGE& pg : w.pages )
                params.insert( params.end(), pg.params.begin(), pg.params.end() );

    for( auto it = aValues.begin(); it != aValues.end(); ++it )
    {
        bool known = std::any_of( params.begin(), params.end(),
                                  [&]( const DATASHEET::IPC_PARAM& p ) { return p.name == it.key(); } );

        if( !known )
            params.push_back( { it.key(), "", "mm", "" } );
    }

    m_values->AppendRows( (int) params.size() );

    for( int r = 0; r < (int) params.size(); r++ )
    {
        const DATASHEET::IPC_PARAM& p = params[r];
        std::string value = aValues.contains( p.name ) ? aValues[p.name].get<std::string>() : p.value;
        bool        estimated = std::find( aEstimated.begin(), aEstimated.end(), p.name ) != aEstimated.end();
        bool        fromSheet = aValues.contains( p.name ) && !estimated;
        bool        choice = p.units.find( ',' ) != std::string::npos;

        m_values->SetCellValue( r, 0, u8( p.name ) );
        m_values->SetReadOnly( r, 0 );
        m_values->SetCellValue( r, 1, u8( value ) );
        m_values->SetCellValue( r, 2, choice ? wxString() : u8( p.units ) );
        m_values->SetReadOnly( r, 2 );
        m_values->SetCellValue( r, 3, estimated   ? _( "estimated (JEDEC typical): check" )
                                      : fromSheet ? _( "datasheet" )
                                                  : u8( p.hint ) );
        m_values->SetReadOnly( r, 3 );

        if( estimated )
            m_values->SetCellTextColour( r, 3, wxColour( 200, 100, 0 ) );

        if( choice )
        {
            wxArrayString opts;

            for( const wxString& o : wxSplit( u8( p.units ), ',' ) )
                opts.Add( o );

            m_values->SetCellEditor( r, 1, new wxGridCellChoiceEditor( opts ) );
        }
    }
}


void DIALOG_DATASHEET_PART::fillDims( int aPackage )
{
    if( m_dims->GetNumberRows() )
        m_dims->DeleteRows( 0, m_dims->GetNumberRows() );

    if( aPackage < 0 )
        return;

    const json& dims = m_info["packages"][aPackage]["dims"];
    int         r = 0;
    m_dims->AppendRows( (int) dims.size() );

    for( auto it = dims.begin(); it != dims.end(); ++it, ++r )
    {
        m_dims->SetCellValue( r, 0, u8( it.key() ) );
        m_dims->SetCellValue( r, 1, fmtDim( it.value(), "min" ) );
        m_dims->SetCellValue( r, 2, fmtDim( it.value(), "nom" ) );
        m_dims->SetCellValue( r, 3, fmtDim( it.value(), "max" ) );
    }
}


void DIALOG_DATASHEET_PART::onGridChanged( wxGridEvent& aEvent )
{
    aEvent.Skip();

    if( aEvent.GetEventObject() == m_values )
    {
        int r = aEvent.GetRow();

        if( m_values->GetCellValue( r, 3 ) != _( "datasheet" ) )
        {
            m_values->SetCellValue( r, 3, _( "entered" ) );
            m_values->SetCellTextColour( r, 3, GetForegroundColour() );
        }
    }

    CallAfter( [this]() { rebuild(); } );
}


void DIALOG_DATASHEET_PART::onTextChanged( wxCommandEvent& aEvent )
{
    aEvent.Skip();

    if( !m_filling )
        rebuild();
}


json DIALOG_DATASHEET_PART::request() const
{
    json pins = json::array();

    for( int r = 0; r < m_pins->GetNumberRows(); r++ )
    {
        if( m_pins->GetCellValue( r, 0 ).Trim().Trim( false ).IsEmpty() )
            continue;

        pins.push_back( { { "number", s8( m_pins->GetCellValue( r, 0 ).Trim().Trim( false ) ) },
                          { "name", s8( m_pins->GetCellValue( r, 1 ).Trim().Trim( false ) ) },
                          { "etype", typeToken( m_pins->GetCellValue( r, 2 ) ) } } );
    }

    json req = { { "op", "build" },
                 { "name", s8( m_name->GetValue() ) },
                 { "reference", s8( m_reference->GetValue() ) },
                 { "description", s8( m_description->GetValue() ) },
                 { "datasheet", s8( wxFileName( m_file->GetValue() ).GetFullName() ) },
                 { "pins", pins } };

    int w = m_wizard->GetSelection();

    if( w > 0 )
    {
        json values = json::object();

        for( int r = 0; r < m_values->GetNumberRows(); r++ )
            values[s8( m_values->GetCellValue( r, 0 ) )] = s8( m_values->GetCellValue( r, 1 ) );

        req["footprint"] = { { "wizard", m_wizardIds[w] },
                             { "values", values },
                             { "extra", m_extra },
                             { "name", s8( m_fpName->GetValue() ) } };
    }

    int lib = m_fpLib ? m_fpLib->GetSelection() : -1;

    if( !m_host.footprintEditor && lib >= 0 && lib < (int) m_fpLibs.size() && m_saveOther->GetValue() )
        req["footprintLibrary"] = s8( m_fpLibs[lib].first );

    return req;
}


void DIALOG_DATASHEET_PART::rebuild()
{
    if( m_filling )
        return;

    json answer = DATASHEET::DatasheetBuildJson( request() );

    m_symbolLib = answer["symbol"].is_string() ? answer["symbol"].get<std::string>() : std::string();
    m_symbolName = answer.value( "symbolName", std::string() );
    m_footprint = answer.contains( "footprint" ) && answer["footprint"].is_string() ? answer["footprint"].get<std::string>()
                                                                                     : std::string();
    m_footprintName = answer.value( "footprintName", std::string() );

    wxString msg = u8( answer.value( "messages", std::string() ) );

    for( const json& w : answer["warnings"] )
        msg += ( msg.IsEmpty() ? wxString() : wxString( wxS( "\n" ) ) ) + u8( w.get<std::string>() );

    m_messages->SetLabel( msg );
    m_messages->Wrap( GetClientSize().x - FromDIP( 20 ) );

    if( m_symbolPreview && m_host.showSymbol )
        m_host.showSymbol( m_symbolPreview, m_symbolLib );

    if( m_fpPreview )
    {
        std::map<wxString, wxString> functions;

        for( int r = 0; r < m_pins->GetNumberRows(); r++ )
            functions[m_pins->GetCellValue( r, 0 )] = m_pins->GetCellValue( r, 1 );

        m_fpPreview->SetPinFunctions( functions );
        m_fpPreview->DisplayFootprintText( u8( m_footprint.empty() ? m_footprint : DATASHEET::FootprintFileText( m_footprint ) ),
                                           m_footprint.empty() ? _( "No footprint: choose a package or a footprint wizard" )
                                                               : wxString() );
    }

    Layout();
}


bool DIALOG_DATASHEET_PART::TransferDataFromWindow()
{
    rebuild();

    if( m_host.footprintEditor ? m_footprint.empty() : m_symbolLib.empty() )
    {
        m_messages->SetLabel( m_host.footprintEditor ? _( "Set up the footprint first: choose a package or a wizard." )
                                                     : _( "There are no pins to make a symbol of." ) );
        return false;
    }

    m_fpLibNick.clear();
    m_fpLibPath.clear();

    if( !m_host.footprintEditor && m_saveOther && m_saveOther->GetValue() && !m_footprint.empty() )
    {
        int lib = m_fpLib->GetSelection();

        if( lib >= 0 && lib < (int) m_fpLibs.size() )
        {
            m_fpLibNick = m_fpLibs[lib].first;
            m_fpLibPath = m_fpLibs[lib].second;
        }
    }

    if( m_host.footprintEditor && m_saveOther && m_saveOther->GetValue() && !m_symbolLib.empty() )
    {
        wxFileDialog dlg( this, _( "Save the Symbol" ), wxEmptyString, u8( m_symbolName ) + wxS( ".kicad_sym" ),
                          _( "KiCad symbol library files" ) + wxS( " (*.kicad_sym)|*.kicad_sym" ),
                          wxFD_SAVE | wxFD_OVERWRITE_PROMPT );

        if( dlg.ShowModal() == wxID_OK )
        {
            wxFFile out( dlg.GetPath(), wxS( "wb" ) );

            if( !out.IsOpened() || !out.Write( m_symbolLib.data(), m_symbolLib.size() ) )
            {
                m_messages->SetLabel( _( "The symbol file could not be written." ) );
                return false;
            }
        }
    }

    return true;
}
