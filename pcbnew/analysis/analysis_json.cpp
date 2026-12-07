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

#include "analysis_json.h"

#include <cmath>

#include "thermal_map.h"

using nlohmann::json;

namespace ANALYSIS
{

static double num( const json& r, const char* k, double d )
{
    auto it = r.find( k );
    return it != r.end() && it->is_number() ? it->get<double>() : d;
}


static std::vector<std::pair<std::string, double>> numMap( const json& r, const char* k )
{
    std::vector<std::pair<std::string, double>> out;
    auto                                        it = r.find( k );

    if( it != r.end() && it->is_object() )
    {
        for( auto e = it->begin(); e != it->end(); ++e )
        {
            if( e->is_number() )
                out.emplace_back( e.key(), e->get<double>() );
        }
    }

    return out;
}


static std::vector<std::string> strList( const json& r, const char* k )
{
    std::vector<std::string> out;
    auto                     it = r.find( k );

    if( it == r.end() )
        return out;

    if( it->is_string() )
        out.push_back( it->get<std::string>() );
    else if( it->is_array() )
    {
        for( const json& e : *it )
        {
            if( e.is_string() )
                out.push_back( e.get<std::string>() );
        }
    }

    return out;
}


static json at( const PT& p )
{
    return json::array( { p.x, p.y } );
}


static json nanToNull( double v )
{
    return std::isfinite( v ) ? json( v ) : json( nullptr );
}


static json findings( const std::vector<FINDING>& fs )
{
    json out = json::array();

    for( const FINDING& f : fs )
    {
        json j = { { "rule", f.rule }, { "level", f.level }, { "text", f.text } };

        if( f.hasAt )
            j["at"] = at( f.at );

        if( !f.layer.empty() )
            j["layer"] = f.layer;

        out.push_back( j );
    }

    return out;
}


static json maps( const std::vector<LAYER_MAP>& ms )
{
    json out = json::array();

    for( const LAYER_MAP& m : ms )
    {
        json v = json::array();

        for( float f : m.v )
            v.push_back( nanToNull( f ) );

        out.push_back( { { "layer", m.layer }, { "x0", m.x0 }, { "y0", m.y0 }, { "h", m.h }, { "nx", m.nx }, { "ny", m.ny }, { "v", v } } );
    }

    return out;
}


static json loadJson( const IR_LOAD& l )
{
    return { { "pad", l.pad }, { "ref", l.ref }, { "amps", l.amps }, { "volts", l.volts }, { "drop_mv", nanToNull( l.dropMv ) },
             { "drop_pct", nanToNull( l.dropPct ) }, { "at", at( l.at ) } };
}


static json irJson( const IR_RESULT& r, bool aMaps )
{
    json loads = json::array(), tracks = json::array(), vias = json::array();

    for( const IR_LOAD& l : r.loads )
        loads.push_back( loadJson( l ) );

    for( const IR_TRACK& t : r.tracks )
        tracks.push_back( { { "at", at( t.at ) }, { "layer", t.layer }, { "width", t.width }, { "length", t.length }, { "amps", t.amps },
                            { "j_a_mm2", t.jAmm2 }, { "limit_a", t.limitA }, { "over", t.over }, { "drop_mv", t.dropMv } } );

    for( const IR_VIA& v : r.vias )
        vias.push_back( { { "at", at( v.at ) }, { "amps", v.amps }, { "limit_a", v.limitA }, { "over", v.over }, { "drill", v.drill } } );

    json out = { { "ok", r.ok }, { "net", r.net }, { "volts", r.volts }, { "current", r.current }, { "source", r.source },
                 { "loads", loads }, { "worst", r.Worst() ? loadJson( *r.Worst() ) : json( nullptr ) },
                 { "tracks", tracks }, { "vias", vias }, { "power_mw", r.powerMw }, { "cell_mm", r.cellMm },
                 { "unknowns", r.unknowns }, { "iterations", r.iterations }, { "residual", r.residual },
                 { "assumed", r.assumed }, { "findings", findings( r.findings ) }, { "notes", r.notes },
                 { "resistivity", r.resistivity }, { "summary", IrSummary( r ) } };

    out["peak_density"] = r.hasPeak ? json( { { "a_mm2", r.peakAmm2 }, { "a_per_mm", r.peakAperMm }, { "at", at( r.peakAt ) },
                                              { "layer", r.peakLayer } } )
                                    : json( nullptr );

    if( std::isfinite( r.copperMaxC ) )
        out["copper_max_c"] = r.copperMaxC;

    if( aMaps )
    {
        out["drop_maps"] = maps( r.drop );
        out["density_maps"] = maps( r.density );
    }

    return out;
}


static IR_OPTIONS irOptions( const json& r )
{
    IR_OPTIONS o;
    o.net = r.value( "net", std::string() );
    o.source = strList( r, "source" );
    o.volts = num( r, "volts", -1 );
    o.loads = numMap( r, "loads" );
    o.current = num( r, "current", -1 );
    o.cell = num( r, "cell", -1 );
    o.plating = num( r, "plating", 0.025 );
    o.tempC = num( r, "temp_c", 25 );
    o.maxDropPct = num( r, "max_drop_pct", 3 );
    o.riseC = num( r, "rise_c", 10 );
    return o;
}


static THERMAL_OPTIONS thermalOptions( const json& r )
{
    THERMAL_OPTIONS o;
    o.powers = numMap( r, "powers" );
    o.limits = numMap( r, "limits" );
    o.thetaJb = numMap( r, "theta_jb" );
    o.ambientC = num( r, "ambient_c", 25 );
    o.airflowMs = num( r, "airflow_ms", 0 );
    o.hTop = num( r, "h_top", -1 );
    o.hBottom = num( r, "h_bottom", -1 );
    o.boardMaxC = num( r, "board_max_c", 105 );
    o.cell = num( r, "cell", -1 );
    o.plating = num( r, "plating", 0.025 );
    o.couple = r.value( "couple", true );

    auto rails = r.find( "rails" );

    if( rails != r.end() && rails->is_object() )
    {
        for( auto e = rails->begin(); e != rails->end(); ++e )
        {
            THERMAL_RAIL rail;
            rail.net = e.key();

            if( e->is_number() )
                rail.current = e->get<double>();
            else if( e->is_object() )
            {
                rail.current = num( *e, "current", -1 );
                rail.loads = numMap( *e, "loads" );
                rail.source = strList( *e, "source" );
                rail.volts = num( *e, "volts", -1 );
                rail.cell = num( *e, "cell", -1 );
            }
            else
                throw ANALYSIS_ERROR( "The rail " + rail.net + " needs a current in amps, or {loads, source}." );

            o.rails.push_back( rail );
        }
    }

    return o;
}


static json thermalJson( const THERMAL_RESULT& r, bool aMaps )
{
    json parts = json::array(), spots = json::array(), rails = json::array();

    for( const THERMAL_PART& p : r.parts )
    {
        json j = { { "ref", p.ref }, { "value", p.value }, { "watts", p.watts }, { "power_from", p.powerFrom }, { "board_c", p.boardC },
                   { "temp_c", p.tempC }, { "max_c", p.maxC }, { "margin_c", p.marginC }, { "over", p.over }, { "at", at( p.at ) } };

        if( std::isfinite( p.junctionC ) )
        {
            j["junction_c"] = p.junctionC;
            j["theta_jb"] = p.thetaJb;
        }

        parts.push_back( j );
    }

    for( const THERMAL_HOTSPOT& s : r.hotspots )
    {
        json j = { { "c", s.c }, { "at", at( s.at ) }, { "layer", s.layer } };

        if( !s.nearRef.empty() )
            j["near"] = s.nearRef;

        if( std::isfinite( s.copperW ) )
            j["copper_w"] = s.copperW;

        spots.push_back( j );
    }

    for( const THERMAL_RAIL_OUT& rl : r.rails )
        rails.push_back( { { "net", rl.net }, { "current_a", rl.currentA }, { "source", rl.source }, { "drop_mv_cold", rl.dropMvCold },
                           { "drop_mv", rl.dropMv }, { "drop_pct", rl.dropPct }, { "power_mw_cold", rl.powerMwCold },
                           { "power_mw", rl.powerMw }, { "copper_max_c", rl.copperMaxC }, { "ok", rl.ok } } );

    json out = { { "ok", r.ok },
                 { "ambient_c", r.ambientC },
                 { "max", { { "c", r.maxC }, { "at", at( r.maxAt ) }, { "layer", r.maxLayer } } },
                 { "parts", parts },
                 { "hotspots", spots },
                 { "rails", rails },
                 { "heat", { { "parts_w", r.partsW }, { "copper_w", r.copperW }, { "total_w", r.totalW },
                             { "to_air_top_w", r.toAirTopW }, { "to_air_bottom_w", r.toAirBottomW } } },
                 { "air", { { "h_top", r.hTop }, { "h_bottom", r.hBottom }, { "airflow_ms", r.airflowMs } } },
                 { "coupling", { { "iterations", r.couplingIterations }, { "settled", r.settled } } },
                 { "cell_mm", r.cellMm },
                 { "unknowns", r.unknowns },
                 { "iterations", r.iterations },
                 { "stackup", r.stackup },
                 { "findings", findings( r.findings ) },
                 { "assumed", r.assumed },
                 { "notes", r.notes },
                 { "summary", ThermalSummary( r ) } };

    if( aMaps )
        out["maps"] = maps( r.maps );

    return out;
}


json RunAnalysisJson( const BOARD* aBoard, const json& aRequest )
{
    if( !aBoard )
        return { { "error", "No board is open." } };

    if( !aRequest.is_object() )
        return { { "error", "The request is not a JSON object." } };

    try
    {
        std::unique_ptr<PHYSICS> phys = ReadBoard( aBoard );
        std::string              kind = aRequest.value( "kind", std::string() );
        bool                     withMaps = aRequest.value( "maps", false );

        if( kind == "ir_drop" )
            return irJson( IrDrop( *phys, irOptions( aRequest ) ), withMaps );

        if( kind == "thermal" )
            return thermalJson( ThermalMap( *phys, thermalOptions( aRequest ) ), withMaps );

        if( kind == "supply_nets" )
            return { { "nets", SupplyNets( *phys ) } };

        return { { "error", "Unknown analysis \"" + kind + "\": ir_drop, thermal or supply_nets." } };
    }
    catch( const ANALYSIS_ERROR& e )
    {
        return { { "error", e.what() } };
    }
}

} // namespace ANALYSIS
