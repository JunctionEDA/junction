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

// File > New Symbol from Datasheet...: the dialog is common/datasheet/dialog_datasheet_part.cpp, the reading and
// the building the shared core (datasheet_part.h).

#include <symbol_edit_frame.h>

#include <confirm.h>
#include <datasheet/dialog_datasheet_part.h>
#include <datasheet/datasheet_part.h>
#include <lib_symbol.h>
#include <lib_symbol_library_manager.h>
#include <libraries/library_manager.h>
#include <pgm_base.h>
#include <sch_io/kicad_sexpr/sch_io_kicad_sexpr.h>
#include <sch_screen.h>
#include <string_utils.h>
#include <widgets/symbol_preview_widget.h>
#include <widgets/wx_panel.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/sizer.h>

namespace
{

/// The "(symbol ...)" of a library holding one symbol, parsed.
std::unique_ptr<LIB_SYMBOL> parseSymbol( const std::string& aLib )
{
    size_t start = aLib.find( "(symbol " );
    size_t end = aLib.rfind( ')' );

    if( start == std::string::npos || end == std::string::npos || end <= start )
        return nullptr;

    std::string              text = aLib.substr( start, end - start );
    std::vector<LIB_SYMBOL*> parsed;

    try
    {
        parsed = SCH_IO_KICAD_SEXPR::ParseLibSymbols( text, "datasheet", 20241209 );
    }
    catch( const IO_ERROR& )
    {
    }

    for( size_t i = 1; i < parsed.size(); i++ )
        delete parsed[i];

    return std::unique_ptr<LIB_SYMBOL>( parsed.empty() ? nullptr : parsed[0] );
}

} // namespace


void SYMBOL_EDIT_FRAME::CreateSymbolFromDatasheet()
{
    DATASHEET_PART_HOST host;
    host.kiway = &Kiway();

    // the preview the symbol chooser shows, holding the symbol of each build
    std::shared_ptr<std::unique_ptr<LIB_SYMBOL>> shown = std::make_shared<std::unique_ptr<LIB_SYMBOL>>();
    EDA_DRAW_PANEL_GAL::GAL_TYPE                 backend = GetCanvas()->GetBackend();

    host.makeSymbolPreview = [this, backend]( wxWindow* aParent ) -> wxWindow*
    {
        WX_PANEL* panel = new WX_PANEL( aParent );
        panel->SetBorders( true, true, true, true );
        panel->SetBorderColor( KIGFX::COLOR4D::BLACK );
        wxBoxSizer* sizer = new wxBoxSizer( wxVERTICAL );
        SYMBOL_PREVIEW_WIDGET* preview = new SYMBOL_PREVIEW_WIDGET( panel, &Kiway(), true, backend );
        preview->SetName( wxS( "datasheet_symbol_preview" ) );
        sizer->Add( preview, 1, wxEXPAND | wxALL, 1 );
        panel->SetSizer( sizer );
        return panel;
    };

    host.showSymbol = [shown]( wxWindow* aPanel, const std::string& aLib )
    {
        SYMBOL_PREVIEW_WIDGET* preview =
                dynamic_cast<SYMBOL_PREVIEW_WIDGET*>( aPanel->FindWindow( wxS( "datasheet_symbol_preview" ) ) );

        if( !preview )
            return;

        std::unique_ptr<LIB_SYMBOL> symbol = parseSymbol( aLib );

        if( symbol )
        {
            preview->DisplayPart( symbol.get(), 1 );
            *shown = std::move( symbol );   // the preview draws it until the next one
        }
        else
        {
            preview->DisplayPart( nullptr, 1 );
            preview->SetStatusText( _( "No pins" ) );
            shown->reset();
        }
    };

    DIALOG_DATASHEET_PART dlg( this, host );

    if( dlg.ShowModal() != wxID_OK )
        return;

    std::unique_ptr<LIB_SYMBOL> symbol = parseSymbol( dlg.GetSymbolLibrary() );

    if( !symbol )
    {
        DisplayError( this, _( "The symbol made from the datasheet could not be read back." ) );
        return;
    }

    // the footprint into the library it was asked for, first: the symbol names it
    if( !dlg.GetFootprintLibraryPath().IsEmpty() && !dlg.GetFootprint().empty() )
    {
        wxFileName fn( dlg.GetFootprintLibraryPath(), wxString::FromUTF8( dlg.GetFootprintName() ), wxS( "kicad_mod" ) );
        wxFFile    out( fn.GetFullPath(), wxS( "wb" ) );
        std::string text = DATASHEET::FootprintFileText( dlg.GetFootprint() ) + "\n";

        if( !out.IsOpened() || !out.Write( text.data(), text.size() ) )
        {
            DisplayError( this, wxString::Format( _( "The footprint could not be written to '%s'." ), fn.GetFullPath() ) );
        }
        else
        {
            out.Close();
            Pgm().GetLibraryManager().ReloadLibraryEntry( LIBRARY_TABLE_TYPE::FOOTPRINT, dlg.GetFootprintLibrary() );
        }
    }

    wxString lib = getTargetLib();
    symbol->SetName( EscapeString( symbol->GetName(), CTX_LIBID ) );

    if( lib.IsEmpty() || !m_libMgr->LibraryExists( lib ) || m_libMgr->IsLibraryReadOnly( lib ) )
    {
        // no library to put it in: an unsaved tab, the first save asks for one (as File > New Symbol does)
        SCH_SCREEN* screen = new SCH_SCREEN();
        CreateUnsavedSymbolTab( symbol.release(), screen );
        GetCanvas()->GetView()->UpdateAllItems( KIGFX::ALL );
        UpdateMsgPanel();
        OnModify();
        AutoSplitCurrentSymbol();
        return;
    }

    if( m_libMgr->SymbolExists( symbol->GetName(), lib ) )
    {
        if( !IsOK( this, wxString::Format( _( "Symbol '%s' already exists in library '%s'.\n\nReplace it?" ),
                                           UnescapeString( symbol->GetName() ), lib ) ) )
        {
            return;
        }
    }

    wxString name = symbol->GetName();
    m_libMgr->UpdateSymbol( symbol.get(), lib );
    SyncLibraries( false );
    LoadSymbol( name, lib, 1 );
    AutoSplitCurrentSymbol();
}
