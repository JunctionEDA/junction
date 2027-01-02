/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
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

#include <collab/sch_vendor_parts.h>
#include <collab/collab_vendor_parts.h>

#include <ki_exception.h>
#include <lib_symbol.h>
#include <libraries/library_manager.h>
#include <libraries/library_table.h>
#include <libraries/symbol_library_adapter.h>
#include <pgm_base.h>
#include <project.h>
#include <project_sch.h>
#include <sch_field.h>
#include <sch_io/kicad_sexpr/sch_io_kicad_sexpr.h>
#include <settings/common_settings.h>
#include <symbol_editor/symbol_editor_settings.h>
#include <symbol_split_units.h>

#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/intl.h>
#include <wx/log.h>


namespace
{

const wxChar* const traceVendorParts = wxT( "COLLAB" );


wxString str( const nlohmann::json& aObject, const char* aKey )
{
    return COLLAB_VENDOR_PARTS::Text( aObject, aKey );
}


void setField( LIB_SYMBOL& aSymbol, const wxString& aName, const wxString& aValue )
{
    if( aName.IsEmpty() || aValue.IsEmpty() )
        return;

    SCH_FIELD* field = aSymbol.FindFieldCaseInsensitive( aName );

    if( !field )
    {
        field = new SCH_FIELD( &aSymbol, FIELD_T::USER, aName );
        field->SetVisible( false );
        aSymbol.AddField( field );
    }

    field->SetText( aValue );
}

} // namespace


wxString SCH_VENDOR_PARTS::LibraryNickname( PROJECT& aProject )
{
    return COLLAB_VENDOR_PARTS::LibraryNickname( aProject );
}


std::unique_ptr<LIB_SYMBOL> SCH_VENDOR_PARTS::SymbolFromPart( const nlohmann::json& aPart,
                                                              const wxString& aNickname, wxString& aError,
                                                              wxString* aNote )
{
    const nlohmann::json cad = aPart.is_object() ? aPart.value( "cad", nlohmann::json() ) : nlohmann::json();
    const nlohmann::json sym = cad.is_object() ? cad.value( "symbol", nlohmann::json() ) : nlohmann::json();
    const nlohmann::json fp = cad.is_object() ? cad.value( "footprint", nlohmann::json() ) : nlohmann::json();

    std::string text = sym.is_object() && sym.contains( "sexpr" ) && sym["sexpr"].is_string()
                               ? sym["sexpr"].get<std::string>() : std::string();

    if( text.empty() )
    {
        aError = _( "No vendor publishes a schematic symbol for this part." );
        return nullptr;
    }

    std::vector<LIB_SYMBOL*> parsed;

    try
    {
        parsed = SCH_IO_KICAD_SEXPR::ParseLibSymbols( text, "vendor part" );
    }
    catch( const IO_ERROR& ioe )
    {
        aError = wxString::Format( _( "The part's symbol could not be read: %s" ), ioe.What() );
    }

    if( parsed.empty() )
    {
        if( aError.IsEmpty() )
            aError = _( "The part's symbol could not be read." );

        return nullptr;
    }

    std::unique_ptr<LIB_SYMBOL> symbol( parsed.front() );

    for( size_t i = 1; i < parsed.size(); ++i )
        delete parsed[i];

    // A symbol the server drew for the part is named in our library; a KiCad standard one
    // (Device:R for a resistor) is kept under the part's own name, so its vendor fields stay
    // with it.
    wxString name = str( sym, "name" );
    wxString libId = str( sym, "lib_id" );

    if( !libId.StartsWith( aNickname + wxS( ":" ) ) || name.IsEmpty() )
    {
        name = str( aPart, "mpn" );

        if( name.IsEmpty() )
            name = str( aPart, "vendor_id" );
    }

    for( const wxChar* bad : { wxS( ":" ), wxS( "/" ), wxS( "\\" ), wxS( " " ), wxS( "\t" ) } )
        name.Replace( bad, wxS( "_" ) );

    if( name.IsEmpty() )
    {
        aError = _( "The part has no name to keep it under." );
        return nullptr;
    }

    symbol->SetName( name );
    symbol->SetLibId( LIB_ID( aNickname, name ) );

    wxString value = str( aPart, "value" );

    if( !value.IsEmpty() )
        symbol->GetValueField().SetText( value );

    wxString fpid = str( fp, "fpid" );

    if( !fpid.IsEmpty() )
        symbol->GetFootprintField().SetText( fpid );

    wxString datasheet = str( aPart, "datasheet" );

    if( !datasheet.IsEmpty()
        && ( symbol->GetDatasheetField().GetText().IsEmpty() || symbol->GetDatasheetField().GetText() == wxS( "~" ) ) )
    {
        symbol->GetDatasheetField().SetText( datasheet );
    }

    wxString description = str( aPart, "description" );

    if( !description.IsEmpty() && symbol->GetDescriptionField().GetText().IsEmpty() )
        symbol->GetDescriptionField().SetText( description );

    // LCSC / Mouser / DigiKey, MPN, Manufacturer: what the BOM and the web editor read
    if( nlohmann::json fields = aPart.value( "fields", nlohmann::json() ); fields.is_object() )
    {
        for( auto it = fields.begin(); it != fields.end(); ++it )
        {
            if( it.value().is_string() )
                setField( *symbol, wxString::FromUTF8( it.key() ),
                          wxString::FromUTF8( it.value().get<std::string>() ) );
        }
    }

    // a big part (an LPDDR4, a 176-pin MCU) comes into the library split into units by function
    SYMBOL_SPLIT_RESULT split = AutoSplitSymbol( *symbol, SYMBOL_EDITOR_SETTINGS::AutoSplitThreshold() );

    if( split.symbol )
    {
        if( aNote )
            *aNote = AutoSplitMessage( name, split, false );

        return std::move( split.symbol );
    }

    return symbol;
}


LIB_ID SCH_VENDOR_PARTS::Install( PROJECT& aProject, const nlohmann::json& aPart, const wxString& aNickname,
                                  wxString& aError, wxString* aNote )
{
    if( aProject.GetProjectPath().IsEmpty() )
    {
        aError = _( "Save the schematic as a project first: vendor parts are kept with the project." );
        return LIB_ID();
    }

    std::unique_ptr<LIB_SYMBOL> symbol = SymbolFromPart( aPart, aNickname, aError, aNote );

    if( !symbol )
        return LIB_ID();

    LIB_ID           id = symbol->GetLibId();
    LIBRARY_MANAGER& manager = Pgm().GetLibraryManager();

    // The footprint first, so the symbol never names one that is not there.
    LIB_ID footprint;

    if( !COLLAB_VENDOR_PARTS::InstallFootprint( aProject, aPart, aNickname, footprint, aError ) )
        return LIB_ID();

    wxFileName symFile = COLLAB_VENDOR_PARTS::LibraryPath( aProject, aNickname, wxS( ".kicad_sym" ) );

    if( !wxFileName::DirExists( symFile.GetPath() )
        && !wxFileName::Mkdir( symFile.GetPath(), wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL ) )
    {
        aError = wxString::Format( _( "Could not create '%s'." ), symFile.GetPath() );
        return LIB_ID();
    }

    if( !COLLAB_VENDOR_PARTS::EnsureProjectRow( LIBRARY_TABLE_TYPE::SYMBOL, aNickname,
                                                COLLAB_VENDOR_PARTS::TableUri( aNickname, wxS( ".kicad_sym" ) ),
                                                aError ) )
    {
        return LIB_ID();
    }

    SYMBOL_LIBRARY_ADAPTER* adapter = PROJECT_SCH::SymbolLibAdapter( &aProject );

    if( !adapter )
    {
        aError = _( "The symbol libraries are not available." );
        return LIB_ID();
    }

    // The sexpr plugin refuses to save into a library file that does not exist yet
    if( !symFile.FileExists() && !adapter->CreateLibrary( aNickname ) )
    {
        aError = wxString::Format( _( "Could not create '%s'." ), symFile.GetFullPath() );
        return LIB_ID();
    }

    if( adapter->SaveSymbol( aNickname, std::move( symbol ), true ) != SYMBOL_LIBRARY_ADAPTER::SAVE_OK )
    {
        aError = wxString::Format( _( "Could not save the symbol in '%s'." ), symFile.GetFullPath() );
        return LIB_ID();
    }

    manager.ReloadLibraryEntry( LIBRARY_TABLE_TYPE::SYMBOL, aNickname, LIBRARY_TABLE_SCOPE::PROJECT );

    wxLogTrace( traceVendorParts, wxS( "vendor part %s kept as %s" ), str( aPart, "vendor_id" ),
                id.Format().wx_str() );

    return id;
}


bool SCH_VENDOR_PARTS::MatchesListing( const LIB_SYMBOL& aSymbol, const nlohmann::json& aHit )
{
    const wxString   vendor = COLLAB_VENDOR_PARTS::VendorName( aHit );
    const wxString   id = str( aHit, "vendor_id" );
    const wxString   mpn = str( aHit, "mpn" );
    const SCH_FIELD* order = vendor.empty() ? nullptr : aSymbol.GetField( vendor );
    const SCH_FIELD* part = aSymbol.GetField( wxS( "MPN" ) );

    return order && !id.empty() && order->GetText() == id
           && ( mpn.empty() || ( part && part->GetText() == mpn ) );
}


wxString SCH_VENDOR_PARTS::ResultTitle( const nlohmann::json& aResult )
{
    return COLLAB_VENDOR_PARTS::ResultTitle( aResult );
}
