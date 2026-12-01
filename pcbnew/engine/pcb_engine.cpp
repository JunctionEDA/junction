/*
 * This program source code file is part of Junction, based on KiCad.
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

#include "pcb_engine.h"

#ifdef __WXWASM__

// The engine itself (pcbnew/wasm_engine) is never asked to hand its work to a newer engine.
bool PCB_ENGINE::UseNewerEngine() { return false; }
wxString PCB_ENGINE::Describe() { return wxEmptyString; }
bool PCB_ENGINE::FillAllZones( BOARD*, BOARD_COMMIT&, KIGFX::PCB_VIEW*, PROGRESS_REPORTER*, wxString* ) { return false; }
bool PCB_ENGINE::RunDrc( BOARD*, DRC_ENGINE*, int, bool, const std::function<void( PCB_MARKER* )>&, PROGRESS_REPORTER*,
                         wxString* )
{
    return false;
}
PCB_MARKER* PCB_ENGINE::MarkerFromJson( BOARD*, DRC_ENGINE*, const nlohmann::json& ) { return nullptr; }

#else

#include <engine_host/engine_host.h>

#include <board.h>
#include <board_commit.h>
#include <collab/pcb_collab_sync.h>
#include <drc/drc_engine.h>
#include <drc/drc_item.h>
#include <drc/drc_rule.h>
#include <pcb_shape.h>
#include <wildcards_and_files_ext.h>
#include <font/outline_font.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <io/kicad/kicad_io_utils.h>
#include <pcb_marker.h>
#include <progress_reporter.h>
#include <project.h>
#include <project/project_file.h>
#include <richio.h>
#include <base_units.h>

#include <map>
#include <mutex>
#include <set>

#include <wx/base64.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/log.h>
#include <wx/translation.h>

static const wxChar* traceEngine = wxT( "JUNCTION_ENGINE" );


bool PCB_ENGINE::UseNewerEngine()
{
    wxString which;

    if( wxGetEnv( wxS( "JX_ENGINE" ), &which ) && which == wxS( "builtin" ) )
        return false;

    return ENGINE_BUNDLES::Active().has_value();
}


wxString PCB_ENGINE::Describe()
{
    return ENGINE_BUNDLES::Describe();
}


namespace
{

wxString readFile( const wxString& aPath, bool* aOk = nullptr )
{
    wxFFile f( aPath, wxS( "rb" ) );
    wxString text;

    bool ok = f.IsOpened() && f.ReadAll( &text, wxConvUTF8 );

    if( aOk )
        *aOk = ok;

    return text;
}


/// A started board engine holding the board as the editor has it now (not as it was last saved).
class SESSION
{
public:
    SESSION() : m_host( wxS( "board" ) ) {}

    bool Open( BOARD* aBoard, PROGRESS_REPORTER* aReporter, wxString* aError )
    {
        std::optional<ENGINE_BUNDLES::BUNDLE> bundle = ENGINE_BUNDLES::Active();

        if( !bundle )
        {
            *aError = _( "No newer engine is in use." );
            return false;
        }

        m_version = bundle->version;

        // The host gets no folder at all: every file it needs goes over the pipe.
        if( !m_host.Start( *bundle, {}, {}, aError ) )
            return failed( aError );

        wxFileName fn( aBoard->GetFileName() );
        wxString   stem = fn.GetName().IsEmpty() ? wxString( wxS( "board" ) ) : fn.GetName();

        m_path = wxS( "/work/" ) + stem + wxS( ".kicad_pcb" );

        // the board as it is in the editor
        STRING_FORMATTER   formatter;
        PCB_IO_KICAD_SEXPR io;

        try
        {
            // exact_layers: a pad on the outer copper layers stays on them (KiCad's save widens it to every layer)
            std::map<std::string, UTF8> props = { { "exact_layers", UTF8( "" ) } };
            io.FormatBoardToFormatter( &formatter, aBoard, &props );
        }
        catch( const std::exception& e )
        {
            *aError = wxString::FromUTF8( e.what() );
            return false;
        }

        // as a save writes it: one item per line (the reader takes lines of a limited length)
        std::string boardText = formatter.GetString();
        KICAD_FORMAT::Prettify( boardText );

        if( !put( wxS( "/work/" ) + stem + wxS( ".kicad_pcb" ), boardText, aReporter, aError ) )
            return failed( aError );

        // the project's settings as the editor holds them, and its custom rules as saved
        std::string pro = "{}\n";
        wxString    dru;

        if( PROJECT* prj = aBoard->GetProject() )
        {
            pro = prj->GetProjectFile().FormatAsString();

            wxFileName rules( prj->GetProjectPath(), prj->GetProjectName(), FILEEXT::DesignRulesFileExtension );
            bool       ok = false;

            if( rules.FileExists() )
                dru = readFile( rules.GetFullPath(), &ok );

            if( ok && !put( wxS( "/work/" ) + stem + wxS( "." ) + FILEEXT::DesignRulesFileExtension,
                            std::string( dru.ToUTF8() ), aReporter, aError ) )
                return failed( aError );
        }

        if( !put( wxS( "/work/" ) + stem + wxS( ".kicad_pro" ), pro, aReporter, aError ) )
            return failed( aError );

        // the outline fonts the board's texts use, named the way the engine looks them up
        bool fonts = false;

        for( KIFONT::OUTLINE_FONT* font : aBoard->GetFonts() )
        {
            wxString file = font->GetFileName();

            if( file.IsEmpty() || !wxFileName::FileExists( file ) )
                continue;

            wxFFile f( file, wxS( "rb" ) );
            wxMemoryBuffer bytes;

            if( !f.IsOpened() )
                continue;

            size_t len = f.Length();
            f.Read( bytes.GetWriteBuf( len ), len );
            bytes.UngetWriteBuf( len );

            wxString name = font->GetName() + wxS( "__" ) + ( font->IsBold() ? wxS( "b" ) : wxS( "" ) )
                            + ( font->IsItalic() ? wxS( "i" ) : wxS( "" ) ) + wxS( "." )
                            + wxFileName( file ).GetExt();
            name.Replace( wxS( "/" ), wxS( "_" ) );
            name.Replace( wxS( "\\" ), wxS( "_" ) );

            if( !request( { { "fn", "fs_put" },
                            { "path", std::string( ( wxS( "/fonts/" ) + name ).ToUTF8() ) },
                            { "b64", std::string( wxBase64Encode( bytes ).ToUTF8() ) } },
                          aReporter, aError ) )
                return failed( aError );

            fonts = true;
        }

        if( fonts && !request( { { "fn", "fonts_changed" } }, aReporter, aError ) )
            return failed( aError );

        std::optional<nlohmann::json> loaded =
                request( { { "fn", "load" }, { "path", std::string( m_path.ToUTF8() ) } }, aReporter, aError );

        if( !loaded )
            return failed( aError );

        if( !loaded->is_number() || loaded->get<int>() != 1 )
        {
            *aError = _( "The engine could not read the board." );
            return false;
        }

        return true;
    }

    std::optional<nlohmann::json> request( const nlohmann::json& aCmd, PROGRESS_REPORTER* aReporter,
                                           wxString* aError )
    {
        std::optional<nlohmann::json> a = m_host.Request( aCmd, aError, aReporter );

        if( !a )
            failed( aError );

        return a;
    }

    /// A failure the engine itself caused (it stopped, crashed or would not start) sets the bundle aside, so the
    /// desktop is back on its own engine from now on.
    bool failed( wxString* aError )
    {
        if( m_host.EngineStopped() && !m_setAside )
        {
            m_setAside = true;
            ENGINE_BUNDLES::SetAside( m_version, *aError );
        }

        return false;
    }

private:
    bool put( const wxString& aPath, const std::string& aText, PROGRESS_REPORTER* aReporter, wxString* aError )
    {
        return request( { { "fn", "fs_put" }, { "path", std::string( aPath.ToUTF8() ) }, { "text", aText } },
                        aReporter, aError )
                .has_value();
    }

    ENGINE_HOST m_host;
    wxString    m_version;
    wxString    m_path;
    bool        m_setAside = false;
};

} // namespace


bool PCB_ENGINE::FillAllZones( BOARD* aBoard, BOARD_COMMIT& aCommit, KIGFX::PCB_VIEW* aView,
                               PROGRESS_REPORTER* aReporter, wxString* aError )
{
    SESSION session;

    if( aReporter )
        aReporter->Report( wxString::Format( _( "Filling zones on %s" ), Describe() ) );

    if( !session.Open( aBoard, aReporter, aError ) )
        return false;

    std::optional<nlohmann::json> fill = session.request( { { "fn", "fill" }, { "teardrops", 1 } }, aReporter,
                                                          aError );

    if( !fill )
        return false;

    if( fill->is_object() && !fill->value( "ok", true ) )
    {
        *aError = wxString::FromUTF8( fill->value( "error", std::string( "the fill failed" ) ) );
        return false;
    }

    std::optional<nlohmann::json> changes = session.request( { { "fn", "zone_changes" } }, aReporter, aError );

    if( !changes || !changes->is_array() )
        return false;

    // A rebuilt teardrop keeps its id (teardrop ids come from what they join), so the engine reports it removed and
    // added again; on this board that is one replacement.
    std::set<std::string> removed, added;

    for( const nlohmann::json& change : *changes )
    {
        std::string kind = change.value( "kind", std::string() );

        if( kind == "REMOVED" )
            removed.insert( change.value( "id", std::string() ) );
        else if( kind == "ADDED" )
            added.insert( change.value( "id", std::string() ) );
    }

    int applied = 0, wanted = 0;

    for( nlohmann::json change : *changes )
    {
        std::string kind = change.value( "kind", std::string() );
        std::string id = change.value( "id", std::string() );

        if( kind == "REMOVED" && added.count( id ) )
            continue;

        // and one already on this board (the engine rebuilt it in place) is a replacement too
        if( kind == "ADDED"
            && ( removed.count( id ) || aBoard->ResolveItem( KIID( wxString::FromUTF8( id ) ), true ) ) )
        {
            change["kind"] = "MODIFIED";
        }

        // KiCad writes a teardrop without its uuid; the change names it, so the item keeps its id here
        std::string sexpr = change.value( "sexpr", std::string() );
        size_t      zoneAt = sexpr.find( "(zone" );

        if( zoneAt != std::string::npos && sexpr.find( "(uuid" ) == std::string::npos && !id.empty() )
        {
            sexpr.insert( zoneAt + 5, " (uuid \"" + id + "\")" );
            change["sexpr"] = sexpr;
        }

        // the fill is this fill's: the zones are filled, not waiting for one
        change["zoneFill"] = true;

        ++wanted;

        if( PCB_COLLAB::ApplyItemChange( aBoard, change, &aCommit, aView ) )
            ++applied;
        else
            wxLogTrace( traceEngine, wxS( "engine fill: %s of %s not applied" ), wxString::FromUTF8( kind ),
                        wxString::FromUTF8( id ) );
    }

    wxLogTrace( traceEngine, wxS( "engine fill: %d of %d changes applied" ), applied, wanted );

    // all or nothing: a fill this board cannot take whole is not a fill
    if( applied != wanted )
    {
        *aError = wxString::Format( _( "%d of the engine's %d zone changes could not be applied." ), wanted - applied,
                                    wanted );
        return false;
    }

    return true;
}


/// A rule a test made for itself rather than one of the compiled rules (the solder mask bridge test's): one
/// stand-in per name and severity, kept for as long as markers may point at it.
static DRC_RULE* testRule( const wxString& aName, int aSeverity, int aSource )
{
    static std::mutex                                       lock;
    static std::map<wxString, std::unique_ptr<DRC_RULE>>    rules;
    std::lock_guard<std::mutex>                             guard( lock );
    wxString key = wxString::Format( wxS( "%s|%d|%d" ), aName, aSeverity, aSource );
    std::unique_ptr<DRC_RULE>&                              rule = rules[key];

    if( !rule )
    {
        rule = std::make_unique<DRC_RULE>( aName );
        rule->m_Severity = (SEVERITY) aSeverity;
        rule->SetImplicitSource( (DRC_IMPLICIT_SOURCE) aSource );
    }

    return rule.get();
}


PCB_MARKER* PCB_ENGINE::MarkerFromJson( BOARD* aBoard, DRC_ENGINE* aDrcEngine, const nlohmann::json& aMarker )
{
    if( !aMarker.is_object() )
        return nullptr;

    std::shared_ptr<DRC_ITEM> item = DRC_ITEM::Create( aMarker.value( "code", 0 ) );

    if( !item )
        return nullptr;

    // the settings key names the error the same way in both builds; a different number means it is not the same
    if( item->GetSettingsKey() != wxString::FromUTF8( aMarker.value( "key", std::string() ) ) )
        return nullptr;

    item->SetErrorMessage( wxString::FromUTF8( aMarker.value( "msg", std::string() ) ) );

    std::vector<KIID> ids;

    for( const nlohmann::json& id : aMarker.value( "items", nlohmann::json::array() ) )
    {
        if( id.is_string() )
            ids.emplace_back( wxString::FromUTF8( id.get<std::string>() ) );
    }

    item->SetItems( ids );

    if( aMarker.contains( "rule" ) )
    {
        wxString name = wxString::FromUTF8( aMarker.value( "rule", std::string() ) );
        int      index = aMarker.value( "ruleIndex", -1 );

        if( index >= 0 && aDrcEngine )
            item->SetViolatingRule( aDrcEngine->RuleAt( index, name ) );
        else
            item->SetViolatingRule( testRule( name, aMarker.value( "ruleSeverity", (int) RPT_SEVERITY_UNDEFINED ),
                                              aMarker.value( "ruleSource", 0 ) ) );
    }

    VECTOR2I    pos( aMarker.value( "x", 0 ), aMarker.value( "y", 0 ) );
    PCB_MARKER* marker = new PCB_MARKER( item, pos, aMarker.value( "layer", (int) UNDEFINED_LAYER ) );

    marker->SetMarkerType( (MARKER_BASE::MARKER_T) aMarker.value( "type", (int) marker->GetMarkerType() ) );

    if( aMarker.contains( "path" ) && aMarker["path"].is_object() )
    {
        const nlohmann::json&  path = aMarker["path"];
        std::vector<PCB_SHAPE> shapes;

        for( const nlohmann::json& j : path.value( "shapes", nlohmann::json::array() ) )
        {
            SHAPE_T   type = (SHAPE_T) j.value( "shape", (int) SHAPE_T::SEGMENT );
            PCB_SHAPE shape( nullptr, type );
            VECTOR2I  a( j.value( "x1", 0 ), j.value( "y1", 0 ) );
            VECTOR2I  b( j.value( "x2", 0 ), j.value( "y2", 0 ) );

            if( type == SHAPE_T::ARC )
            {
                shape.SetArcGeometry( a, VECTOR2I( j.value( "mx", 0 ), j.value( "my", 0 ) ), b );
            }
            else
            {
                shape.SetStart( a );
                shape.SetEnd( b );
            }

            shape.SetWidth( j.value( "w", 0 ) );
            shape.SetLayer( (PCB_LAYER_ID) j.value( "layer", (int) Edge_Cuts ) );
            shapes.push_back( std::move( shape ) );
        }

        marker->SetPath( shapes, VECTOR2I( path.value( "x1", 0 ), path.value( "y1", 0 ) ),
                         VECTOR2I( path.value( "x2", 0 ), path.value( "y2", 0 ) ) );
    }

    // an exclusion is the board's (RecordDRCExclusions / ResolveDRCExclusions match it), not the engine's
    return marker;
}


bool PCB_ENGINE::RunDrc( BOARD* aBoard, DRC_ENGINE* aDrcEngine, int aUnits, bool aReportAllTrackErrors,
                         const std::function<void( PCB_MARKER* )>& aOnMarker, PROGRESS_REPORTER* aReporter,
                         wxString* aError )
{
    SESSION session;

    if( aReporter )
        aReporter->Report( wxString::Format( _( "Checking on %s" ), Describe() ) );

    if( !session.Open( aBoard, aReporter, aError ) )
        return false;

    std::optional<nlohmann::json> run = session.request( { { "fn", "drc" },
                                                           { "path", "/work/drc.json" },
                                                           { "allTrackErrors", aReportAllTrackErrors ? 1 : 0 },
                                                           { "units", aUnits } },
                                                         aReporter, aError );

    if( !run )
        return false;

    if( !run->is_object() || !run->value( "ok", false ) )
    {
        *aError = wxString::FromUTF8( run->is_object() ? run->value( "error", std::string( "DRC failed" ) )
                                                       : std::string( "DRC failed" ) );
        return false;
    }

    std::optional<nlohmann::json> markers = session.request( { { "fn", "markers" } }, aReporter, aError );

    if( !markers || !markers->is_array() )
    {
        if( markers )
            *aError = _( "The engine did not list its markers." );

        return false;
    }

    // all or nothing: a marker this build cannot make means the engine is not one it can show
    std::vector<std::unique_ptr<PCB_MARKER>> made;

    for( const nlohmann::json& m : *markers )
    {
        PCB_MARKER* marker = MarkerFromJson( aBoard, aDrcEngine, m );

        if( !marker )
        {
            *aError = wxString::Format( _( "The engine reported a check this desktop does not know (%s)." ),
                                        wxString::FromUTF8( m.value( "key", std::string() ) ) );
            return false;
        }

        made.emplace_back( marker );
    }

    for( std::unique_ptr<PCB_MARKER>& marker : made )
        aOnMarker( marker.release() );

    return true;
}

#endif // __WXWASM__
