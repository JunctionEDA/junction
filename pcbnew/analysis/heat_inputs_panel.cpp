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

#include "heat_inputs_panel.h"
#include "board_physics.h"
#include "design_inputs.h"

#include <cmath>
#include <map>
#include <mutex>
#include <thread>

#include <board.h>
#include <datasheet/datasheet_power.h>
#include <kicad_curl/kicad_curl_easy.h>
#include <paths.h>
#include <widgets/wx_grid.h>
#include <wx/event.h>
#include <wx/ffile.h>
#include <wx/filename.h>
#include <wx/sizer.h>
#include <wx/settings.h>
#include <wx/stattext.h>
#include <wx/intl.h>

using json = nlohmann::json;

namespace ANALYSIS
{

// ---------------------------------------------------------------- the datasheets' facts, kept by address

static std::mutex                  s_factsLock;
static std::map<std::string, json> s_facts;   // key -> facts, or { error }


static std::string sheetKey( const json& aSheet )
{
    return aSheet.value( "url", std::string() ) + "|" + aSheet.value( "mpn", std::string() ) + "|"
           + aSheet.value( "footprint", std::string() );
}


static wxString cacheFile( const std::string& aKey )
{
    // FNV-1a: the same name on every run and platform
    uint64_t h = 1469598103934665603ULL;

    for( unsigned char c : aKey )
    {
        h ^= c;
        h *= 1099511628211ULL;
    }

    wxFileName fn( PATHS::GetUserCachePath(), wxString::Format( wxS( "%016llx.json" ), (unsigned long long) h ) );
    fn.AppendDir( wxS( "datasheet-power" ) );
    return fn.GetFullPath();
}


static bool knownFacts( const std::string& aKey, json& aOut )
{
    {
        std::lock_guard<std::mutex> lock( s_factsLock );
        auto                        it = s_facts.find( aKey );

        if( it != s_facts.end() )
        {
            aOut = it->second;
            return true;
        }
    }

    wxFFile f( cacheFile( aKey ), wxS( "rb" ) );
    wxString text;

    if( !f.IsOpened() || !f.ReadAll( &text ) )
        return false;

    try
    {
        aOut = json::parse( text.ToStdString( wxConvUTF8 ) );
    }
    catch( ... )
    {
        return false;
    }

    std::lock_guard<std::mutex> lock( s_factsLock );
    s_facts[aKey] = aOut;
    return true;
}


static json readSheet( const json& aSheet )
{
    std::string url = aSheet.value( "url", std::string() );
    std::vector<std::string> urls;

    if( url.rfind( "http://", 0 ) == 0 )
        urls = { "https://" + url.substr( 7 ), url };
    else
        urls = { url };

    std::string error = "could not be fetched";

    for( const std::string& u : urls )
    {
        KICAD_CURL_EASY curl;
        curl.SetURL( u );
        curl.SetUserAgent( "Mozilla/5.0 (compatible; junction-datasheets)" );
        curl.SetHeader( "Accept", "application/pdf,*/*;q=0.5" );
        curl.SetFollowRedirects( true );
        curl.SetConnectTimeout( 10 );
        curl.SetTimeout( 60 );

        if( curl.Perform() != 0 )
        {
            error = "the site did not answer";
            continue;
        }

        int status = curl.GetResponseStatusCode();

        if( status != 200 )
        {
            error = "the site answered " + std::to_string( status );
            continue;
        }

        const std::string& bytes = curl.GetBuffer();

        if( bytes.compare( 0, 5, "%PDF-" ) != 0 && bytes.find( "%PDF-" ) > 1024 )
        {
            error = "the address is not a PDF";
            continue;
        }

        json request = { { "mpn", aSheet.value( "mpn", std::string() ) },
                         { "footprint", aSheet.value( "footprint", std::string() ) },
                         { "pins", aSheet.value( "pins", 0 ) } };
        json facts = DATASHEET::DatasheetPowerJson( request, bytes );

        if( facts.contains( "error" ) && facts["error"].is_string() )
        {
            error = facts["error"].get<std::string>();
            continue;
        }

        return facts;
    }

    return { { "error", error } };
}


json DATASHEET_FACTS_JOB::Known( const json& aDatasheets, std::vector<std::string>* aMissing )
{
    json byRef = json::object();

    if( !aDatasheets.is_array() )
        return byRef;

    for( const json& s : aDatasheets )
    {
        json f;

        if( !knownFacts( sheetKey( s ), f ) )
        {
            if( aMissing )
                aMissing->push_back( sheetKey( s ) );

            continue;
        }

        if( f.contains( "error" ) )
            continue;

        for( const json& r : s.value( "refs", json::array() ) )
            if( r.is_string() )
                byRef[r.get<std::string>()] = f;
    }

    return byRef;
}


struct DATASHEET_FACTS_JOB::STATE
{
    std::mutex    lock;
    wxEvtHandler* owner = nullptr;
    bool          cancelled = false;
};


std::shared_ptr<DATASHEET_FACTS_JOB> DATASHEET_FACTS_JOB::Start( wxEvtHandler* aOwner, const json& aDatasheets, DONE aDone )
{
    auto job = std::make_shared<DATASHEET_FACTS_JOB>();
    job->m_state = std::make_shared<STATE>();
    job->m_state->owner = aOwner;
    std::shared_ptr<STATE> state = job->m_state;
    json                   sheets = aDatasheets.is_array() ? aDatasheets : json::array();

    std::thread(
            [state, sheets, aDone]()
            {
                json                     byRef = json::object();
                std::vector<std::string> read, failed;

                for( const json& s : sheets )
                {
                    {
                        std::lock_guard<std::mutex> lock( state->lock );

                        if( state->cancelled )
                            return;
                    }

                    std::string key = sheetKey( s );
                    json        f;

                    if( !knownFacts( key, f ) )
                    {
                        f = readSheet( s );

                        {
                            std::lock_guard<std::mutex> lock( s_factsLock );
                            s_facts[key] = f;
                        }

                        // a sheet that was read is kept on disk; a failure is tried again next run
                        if( !f.contains( "error" ) )
                        {
                            wxFileName fn( cacheFile( key ) );
                            fn.Mkdir( wxS_DIR_DEFAULT, wxPATH_MKDIR_FULL );
                            wxFFile out( fn.GetFullPath(), wxS( "wb" ) );

                            if( out.IsOpened() )
                                out.Write( wxString::FromUTF8( f.dump() ) );
                        }
                    }

                    std::string refs;

                    for( const json& r : s.value( "refs", json::array() ) )
                        if( r.is_string() )
                        {
                            refs += ( refs.empty() ? "" : ", " ) + r.get<std::string>();

                            if( !f.contains( "error" ) )
                                byRef[r.get<std::string>()] = f;
                        }

                    if( f.contains( "error" ) )
                        failed.push_back( refs + " (" + f.value( "error", std::string() ) + ")" );
                    else
                        read.push_back( refs );
                }

                std::lock_guard<std::mutex> lock( state->lock );

                if( state->owner && !state->cancelled )
                    state->owner->CallAfter(
                            [state, byRef, read, failed, aDone]()
                            {
                                if( !state->cancelled )
                                    aDone( byRef, read, failed );
                            } );
            } )
            .detach();

    return job;
}


void DATASHEET_FACTS_JOB::Cancel()
{
    if( !m_state )
        return;

    std::lock_guard<std::mutex> lock( m_state->lock );
    m_state->cancelled = true;
    m_state->owner = nullptr;
}


DATASHEET_FACTS_JOB::~DATASHEET_FACTS_JOB()
{
    Cancel();
}


json BoardDesignInputs( BOARD* aBoard, const json& aFacts, const json& aRequest )
{
    std::unique_ptr<PHYSICS> phys = ReadBoard( aBoard );
    json                     rq = aRequest.is_object() ? aRequest : json::object();
    rq["facts"] = aFacts;
    return DesignInputsJson( *phys, rq );
}


wxString DatasheetsLine( size_t aTotal, const std::vector<std::string>& aRead, const std::vector<std::string>& aFailed, bool aReading )
{
    if( aTotal == 0 )
        return _( "No datasheet links on the parts: their power is estimated from what they are." );

    if( aReading )
        return wxString::Format( _( "Reading %d datasheet(s) for the parts' power..." ), (int) aTotal );

    wxString s = wxString::Format( _( "%d of %d datasheets read" ), (int) aRead.size(), (int) aTotal );

    if( !aFailed.empty() )
    {
        s << _( "; not read: " );

        for( size_t i = 0; i < aFailed.size(); i++ )
            s << ( i ? wxS( "; " ) : wxString() ) << wxString::FromUTF8( aFailed[i] );
    }

    return s + wxS( "." );
}


// ---------------------------------------------------------------- the heat sources panel

static std::map<std::string, double> s_typed;   // "p|U1|mw", "p|U1|limit", "r|+3V3|a"

enum PART_COL { PC_REF, PC_MW, PC_LIMIT, PC_FROM };
enum RAIL_COL { RC_NET, RC_VOLTS, RC_AMPS, RC_FROM };


static wxString sourceText( const json& aPart )
{
    static const std::map<std::string, wxString> what = {
        { "datasheet", _( "Datasheet" ) },      { "field", _( "Power field" ) },     { "regulator", _( "Regulator loss" ) },
        { "estimate", _( "Estimate" ) },        { "led", _( "LED current" ) },       { "termination", _( "DDR termination" ) },
        { "series", _( "Series loss" ) },       { "resistor", _( "Resistor I²R" ) }, { "given", _( "Given" ) }
    };
    std::string from = aPart.value( "from", std::string() );
    auto        it = what.find( from );
    wxString    s = it != what.end() ? it->second : wxString::FromUTF8( from );

    if( aPart.contains( "page" ) && aPart["page"].is_number() )
        s << wxString::Format( _( ", p. %d" ), aPart["page"].get<int>() );

    return s;
}


static wxString num( double v, int digits )
{
    if( !std::isfinite( v ) )
        return wxString();

    double k = std::pow( 10.0, digits );
    return wxString::FromUTF8( Num( std::round( v * k ) / k ) );
}


static double cellNum( WX_GRID* g, int r, int c )
{
    double v;
    wxString s = g->GetCellValue( r, c ).Strip( wxString::both );

    if( s.IsEmpty() || !s.ToCDouble( &v ) )
        return NAN;

    return v;
}


static WX_GRID* makeGrid( wxWindow* aParent, const std::vector<std::pair<wxString, int>>& aCols, int aHeight )
{
    WX_GRID* g = new WX_GRID( aParent, wxID_ANY, wxDefaultPosition, wxSize( -1, aParent->FromDIP( aHeight ) ) );
    g->CreateGrid( 0, (int) aCols.size() );
    g->SetRowLabelSize( 0 );
    g->SetColLabelSize( aParent->FromDIP( 22 ) );
    g->DisableDragRowSize();

    for( size_t c = 0; c < aCols.size(); c++ )
    {
        g->SetColLabelValue( (int) c, aCols[c].first );
        g->SetColSize( (int) c, aParent->FromDIP( aCols[c].second ) );
    }

    return g;
}


HEAT_INPUTS_PANEL::HEAT_INPUTS_PANEL( wxEvtHandler* aOwner, BOARD* aBoard, wxWindow* aPartsParent, wxSizer* aPartsSizer,
                                      wxWindow* aRailsParent, wxSizer* aRailsSizer, std::function<void( double, double )> aFocus ) :
        m_board( aBoard ),
        m_focus( std::move( aFocus ) )
{
    m_parts = makeGrid( aPartsParent, { { _( "Part" ), 52 }, { _( "Power (mW)" ), 78 }, { _( "Limit (°C)" ), 66 }, { _( "From" ), 120 } }, 230 );
    m_why = new wxStaticText( aPartsParent, wxID_ANY, _( "Select a part to see how its power was found." ) );
    m_why->Wrap( aPartsParent->FromDIP( 320 ) );
    m_sheets = new wxStaticText( aPartsParent, wxID_ANY, _( "Working out the parts' power..." ) );
    m_sheets->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    aPartsSizer->Add( m_parts, 0, wxEXPAND | wxALL, 4 );
    aPartsSizer->Add( m_why, 0, wxEXPAND | wxLEFT | wxRIGHT, 4 );
    aPartsSizer->Add( m_sheets, 0, wxEXPAND | wxALL, 4 );

    m_rails = makeGrid( aRailsParent, { { _( "Rail" ), 80 }, { _( "Volts" ), 48 }, { _( "Current (A)" ), 78 }, { _( "From" ), 110 } }, 110 );
    aRailsSizer->Insert( 0, m_rails, 0, wxEXPAND | wxALL, 4 );

    m_parts->Bind( wxEVT_GRID_CELL_CHANGED, [this]( wxGridEvent& e ) { edited( 0, e.GetRow(), e.GetCol() ); } );
    m_rails->Bind( wxEVT_GRID_CELL_CHANGED, [this]( wxGridEvent& e ) { edited( 1, e.GetRow(), e.GetCol() ); } );
    m_parts->Bind( wxEVT_GRID_SELECT_CELL,
                   [this]( wxGridEvent& e )
                   {
                       e.Skip();
                       std::string ref = m_parts->GetCellValue( e.GetRow(), PC_REF ).ToStdString( wxConvUTF8 );

                       for( const json& p : m_inputs.value( "parts", json::array() ) )
                           if( p.value( "ref", std::string() ) == ref )
                           {
                               m_why->SetLabel( wxString::FromUTF8( ref + " " + p.value( "value", std::string() ) + ": "
                                                                    + p.value( "why", std::string() ) ) );
                               m_why->Wrap( m_why->GetParent()->FromDIP( 320 ) );

                               if( p.contains( "at" ) && p["at"].is_array() && p["at"].size() == 2 && m_focus )
                                   m_focus( p["at"][0].get<double>(), p["at"][1].get<double>() );
                           }
                   } );

    // what the board and the datasheets read before say at once; the others are read in the background
    json first = BoardDesignInputs( m_board, json::object() );
    json sheets = first.value( "datasheets", json::array() );
    std::vector<std::string> missing;
    json known = DATASHEET_FACTS_JOB::Known( sheets, &missing );
    m_inputs = known.empty() ? first : BoardDesignInputs( m_board, known );
    fill();

    if( missing.empty() )
    {
        for( const json& s : sheets )
        {
            json        f;
            std::string refs;

            for( const json& r : s.value( "refs", json::array() ) )
                if( r.is_string() )
                    refs += ( refs.empty() ? "" : ", " ) + r.get<std::string>();

            if( knownFacts( sheetKey( s ), f ) && !f.contains( "error" ) )
                m_read.push_back( refs );
            else
                m_failed.push_back( refs + " (" + f.value( "error", std::string( "not read" ) ) + ")" );
        }

        m_sheets->SetLabel( DatasheetsLine( sheets.size(), m_read, m_failed, false ) );
        m_sheets->Wrap( aPartsParent->FromDIP( 320 ) );
        return;
    }

    m_sheets->SetLabel( DatasheetsLine( missing.size(), {}, {}, true ) );
    m_job = DATASHEET_FACTS_JOB::Start( aOwner, sheets,
                                        [this, total = sheets.size()]( const json& aFacts, const std::vector<std::string>& aRead,
                                                                       const std::vector<std::string>& aFailed )
                                        {
                                            m_read = aRead;
                                            m_failed = aFailed;
                                            m_inputs = BoardDesignInputs( m_board, aFacts );
                                            fill();
                                            m_sheets->SetLabel( DatasheetsLine( total, m_read, m_failed, false ) );
                                            m_sheets->Wrap( m_sheets->GetParent()->FromDIP( 320 ) );
                                        } );
}


HEAT_INPUTS_PANEL::~HEAT_INPUTS_PANEL()
{
    if( m_job )
        m_job->Cancel();
}


void HEAT_INPUTS_PANEL::fill()
{
    if( m_parts->GetNumberRows() )
        m_parts->DeleteRows( 0, m_parts->GetNumberRows() );

    if( m_rails->GetNumberRows() )
        m_rails->DeleteRows( 0, m_rails->GetNumberRows() );

    for( const json& p : m_inputs.value( "parts", json::array() ) )
    {
        double watts = p.value( "watts", 0.0 );
        bool   limit = p.contains( "tj_max_c" ) && p["tj_max_c"].is_number();

        if( watts < 0.0005 && !limit )
            continue;

        std::string ref = p.value( "ref", std::string() );
        auto        tm = s_typed.find( "p|" + ref + "|mw" );
        auto        tl = s_typed.find( "p|" + ref + "|limit" );
        int         r = m_parts->GetNumberRows();
        m_parts->AppendRows( 1 );
        m_parts->SetCellValue( r, PC_REF, wxString::FromUTF8( ref ) );
        m_parts->SetCellValue( r, PC_MW, num( tm != s_typed.end() ? tm->second : watts * 1000, 1 ) );
        m_parts->SetCellValue( r, PC_LIMIT, tl != s_typed.end() ? num( tl->second, 1 )
                                                               : limit ? num( p["tj_max_c"].get<double>(), 1 ) : wxString() );
        m_parts->SetCellValue( r, PC_FROM, tm != s_typed.end() ? _( "Typed" ) : sourceText( p ) );
        m_parts->SetReadOnly( r, PC_REF );
        m_parts->SetReadOnly( r, PC_FROM );
    }

    for( const json& x : m_inputs.value( "rails", json::array() ) )
    {
        double amps = x.value( "current_a", 0.0 );

        if( amps <= 0 )
            continue;

        std::string net = x.value( "net", std::string() );
        auto        t = s_typed.find( "r|" + net + "|a" );
        int         r = m_rails->GetNumberRows();
        m_rails->AppendRows( 1 );
        m_rails->SetCellValue( r, RC_NET, wxString::FromUTF8( net ) );
        m_rails->SetCellValue( r, RC_VOLTS, num( x.value( "volts", 0.0 ), 3 ) );
        m_rails->SetCellValue( r, RC_AMPS, num( t != s_typed.end() ? t->second : amps, 3 ) );
        m_rails->SetCellValue( r, RC_FROM, t != s_typed.end() ? _( "Typed" )
                                                              : x.value( "source_ref", std::string() ).empty()
                                                                        ? _( "Its loads (no source found)" )
                                                                        : wxString::FromUTF8( x.value( "source_ref", std::string() ) + " ("
                                                                                              + x.value( "source_kind", std::string( "source" ) ) + ")" ) );

        for( int c : { RC_NET, RC_VOLTS, RC_FROM } )
            m_rails->SetReadOnly( r, c );
    }
}


void HEAT_INPUTS_PANEL::edited( int aGrid, int aRow, int aCol )
{
    WX_GRID* g = aGrid ? m_rails : m_parts;
    std::string name = g->GetCellValue( aRow, 0 ).ToStdString( wxConvUTF8 );
    double      v = cellNum( g, aRow, aCol );

    if( aGrid == 0 && ( aCol == PC_MW || aCol == PC_LIMIT ) )
    {
        s_typed["p|" + name + ( aCol == PC_MW ? "|mw" : "|limit" )] = v;

        if( aCol == PC_MW )
            g->SetCellValue( aRow, PC_FROM, _( "Typed" ) );
    }
    else if( aGrid == 1 && aCol == RC_AMPS )
    {
        s_typed["r|" + name + "|a"] = v;
        g->SetCellValue( aRow, RC_FROM, _( "Typed" ) );
    }
}


json HEAT_INPUTS_PANEL::Powers() const
{
    json out = json::object();

    for( int r = 0; r < m_parts->GetNumberRows(); r++ )
    {
        double mw = cellNum( m_parts, r, PC_MW );

        if( std::isfinite( mw ) && mw > 0 )
            out[m_parts->GetCellValue( r, PC_REF ).ToStdString( wxConvUTF8 )] = mw / 1000;
    }

    return out;
}


json HEAT_INPUTS_PANEL::Limits() const
{
    json out = json::object();

    for( int r = 0; r < m_parts->GetNumberRows(); r++ )
    {
        double c = cellNum( m_parts, r, PC_LIMIT );

        if( std::isfinite( c ) && c > 0 )
            out[m_parts->GetCellValue( r, PC_REF ).ToStdString( wxConvUTF8 )] = c;
    }

    return out;
}


json HEAT_INPUTS_PANEL::ThetaJb() const
{
    return m_inputs.value( "theta_jb", json::object() );
}


json HEAT_INPUTS_PANEL::Rails() const
{
    json out = json::object();

    for( int r = 0; r < m_rails->GetNumberRows(); r++ )
    {
        double      a = cellNum( m_rails, r, RC_AMPS );
        std::string net = m_rails->GetCellValue( r, RC_NET ).ToStdString( wxConvUTF8 );

        if( !std::isfinite( a ) || a <= 0 )
            continue;

        for( const json& x : m_inputs.value( "rails", json::array() ) )
        {
            if( x.value( "net", std::string() ) != net )
                continue;

            // the loads as worked out, scaled when the current was typed over
            double was = x.value( "current_a", 0.0 );
            double k = was > 0 ? a / was : 1;
            json   loads = json::object();

            for( auto it = x["loads"].begin(); it != x["loads"].end(); ++it )
                if( it->is_number() )
                    loads[it.key()] = it->get<double>() * k;

            json rail = { { "current", a }, { "loads", loads } };

            if( x.contains( "source" ) && x["source"].is_array() && !x["source"].empty() )
                rail["source"] = x["source"];

            if( x.value( "volts_from", std::string() ) != "its name" )
                rail["volts"] = x.value( "volts", 0.0 );

            out[net] = rail;
        }
    }

    return out;
}


wxString HEAT_INPUTS_PANEL::From( const std::string& aRef ) const
{
    if( s_typed.count( "p|" + aRef + "|mw" ) )
        return _( "Typed" );

    for( const json& p : m_inputs.value( "parts", json::array() ) )
        if( p.value( "ref", std::string() ) == aRef )
            return sourceText( p );

    return wxString();
}

} // namespace ANALYSIS
