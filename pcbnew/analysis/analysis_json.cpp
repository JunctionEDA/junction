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
#include "bga_fanout.h"
#include "hand_route.h"
#include "retrace.h"
#include "sketch_route.h"
#include "active_route.h"
#include "bus_tune.h"
#include "dfa.h"
#include "fab_rules.h"
#include "off_grid.h"
#include "main_paths.h"
#include "printed.h"
#include "testpoints.h"
#include "pin_swap.h"
#include "autoroute/ar_router.h"
#include "autoplace.h"
#include "vendor_bom_board.h"
#include "panelize.h"
#include "board_extras.h"
#include "rule_sets.h"
#include "body_clearance.h"
#include "enclosure.h"
#include "layout_reuse.h"
#include "layout_candidates.h"
#include "design_assertions.h"
#include "design_inputs.h"
#include "constraint_model.h"
#include "reliability.h"
#include "em_line.h"
#include "em_model.h"

#include <algorithm>
#include <cmath>

#include "si_channel.h"
#include "si_check.h"
#include "si_common.h"
#include "si_ddr.h"
#include "pdn_ac.h"
#include "point_probe.h"
#include "si_wave.h"
#include "thermal_map.h"
#include "thermal_3d.h"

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


// ---------------------------------------------------------------- signal integrity (sim/si-check.ts SiOptions / SiResult)

static SI_OPTIONS siOptions( const json& r )
{
    SI_OPTIONS o;
    o.nets = strList( r, "nets" );
    o.all = r.value( "scope", std::string() ) == "all";
    o.margin = num( r, "margin", 0 );
    o.step = num( r, "step", 0 );
    o.returnViaMm = num( r, "return_via_mm", 0 );
    o.rateGbps = num( r, "rate_gbps", 0 );
    o.maxStubMm = num( r, "max_stub_mm", 0 );
    o.perforationMm = num( r, "perforation_mm", 0 );

    for( const auto& [k, v] : numMap( r, "rates" ) )
        o.rates[k] = v;

    if( r.contains( "backdrill_oversize" ) && r["backdrill_oversize"].is_number() )
    {
        o.hasBackdrillOversize = true;
        o.backdrillOversize = r["backdrill_oversize"].get<double>();
    }

    if( r.contains( "backdrill_residual_mm" ) && r["backdrill_residual_mm"].is_number() )
    {
        o.hasBackdrillResidual = true;
        o.backdrillResidualMm = r["backdrill_residual_mm"].get<double>();
    }

    return o;
}


json SiJson( const SI_RESULT& r )
{
    json nets = json::array(), findings = json::array(), vias = json::array(), drills = json::array();

    for( const SI_NET& n : r.nets )
    {
        json ref = json::object();

        for( const auto& [k, v] : n.reference )
            ref[k] = v;

        json j = { { "net", n.net },       { "kind", n.kind },      { "length_mm", n.lengthMm },
                   { "layers", n.layers }, { "reference", ref },    { "solid_pct", n.solidPct },
                   { "gap_mm", n.gapMm },  { "edge_mm", n.edgeMm }, { "far_mm", n.farMm },
                   { "splits", n.splits }, { "vias", n.vias } };

        if( !n.iface.empty() )
            j["interface"] = n.iface;

        if( n.rateGbps )
            j["rate_gbps"] = *n.rateGbps;

        if( n.antennaMm )
            j["antenna_mm"] = *n.antennaMm;

        if( n.worstStubMm )
            j["worst_stub_mm"] = *n.worstStubMm;

        if( n.maxStubMm )
            j["max_stub_mm"] = *n.maxStubMm;

        nets.push_back( j );
    }

    for( const SI_FINDING& f : r.findings )
    {
        json j = { { "rule", f.rule }, { "level", f.level }, { "net", f.net }, { "text", f.text } };

        if( f.hasAt )
            j["at"] = at( f.at );

        if( !f.layer.empty() )
            j["layer"] = f.layer;

        if( f.lengthMm )
            j["length_mm"] = *f.lengthMm;

        if( !f.refs.empty() )
            j["refs"] = f.refs;

        findings.push_back( j );
    }

    for( const SI_VIA& v : r.vias )
    {
        vias.push_back( { { "net", v.net },
                          { "at", at( v.at ) },
                          { "id", v.id },
                          { "joined", v.joined },
                          { "span", json::array( { v.spanTop, v.spanBottom } ) },
                          { "stub_top_mm", v.stubTopMm },
                          { "stub_bottom_mm", v.stubBottomMm },
                          { "resonance_ghz", v.resonanceGhz ? json( *v.resonanceGhz ) : json() },
                          { "limit_mm", v.limitMm ? json( *v.limitMm ) : json() },
                          { "backdrilled", v.backdrilled },
                          { "ok", v.ok } } );
    }

    for( const SI_BACKDRILL_PLAN& b : r.backdrill )
    {
        json j = { { "net", b.net },
                   { "at", at( b.at ) },
                   { "id", b.id },
                   { "key", b.key },
                   { "start", b.start },
                   { "end", b.end },
                   { "must_not_cut", b.mustNotCut },
                   { "size", b.size },
                   { "stub_before_mm", b.stubBeforeMm },
                   { "stub_after_mm", b.stubAfterMm },
                   { "depth_mm", b.depthMm } };

        if( !b.warning.empty() )
            j["warning"] = b.warning;

        drills.push_back( j );
    }

    return { { "ok", r.ok },
             { "stackup", r.stackup },
             { "nets", nets },
             { "findings", findings },
             { "vias", vias },
             { "backdrill", drills },
             { "rules",
               { { "margin_h", r.marginH },
                 { "return_via_mm", r.returnViaMm },
                 { "step_mm", r.stepMm },
                 { "stub_rule", r.stubRule } } },
             { "notes", r.notes },
             { "summary", SiSummary( r ) } };
}


// ---------------------------------------------------------------- waveform, channel and DDR (sim/integrity-run.ts)

static std::optional<double> optNum( const json& r, const char* k )
{
    auto it = r.find( k );

    if( it != r.end() && it->is_number() && std::isfinite( it->get<double>() ) )
        return it->get<double>();

    return std::nullopt;
}


static json optJson( const std::optional<double>& v )
{
    return v ? json( *v ) : json( nullptr );
}


static std::string str( const json& r, const char* k )
{
    auto it = r.find( k );
    return it != r.end() && it->is_string() ? it->get<std::string>() : std::string();
}


/// The project's model file a name points at (an IBIS .ibs, an .ami, a Touchstone .sNp), by any spelling of its path.
static bool fileText( const json& files, const std::string& name, std::string& aName, std::string& aText )
{
    if( name.empty() || !files.is_object() )
        return false;

    auto norm = []( std::string x )
    {
        for( char& c : x )
            if( c == '\\' )
                c = '/';

        if( x.rfind( "${KIPRJMOD}/", 0 ) == 0 )
            x = x.substr( 12 );

        if( x.rfind( "./", 0 ) == 0 )
            x = x.substr( 2 );

        for( char& c : x )
            c = (char) std::tolower( (unsigned char) c );

        return x;
    };

    auto base = []( const std::string& x )
    {
        size_t k = x.rfind( '/' );
        return k == std::string::npos ? x : x.substr( k + 1 );
    };

    std::string want = norm( name );

    for( auto it = files.begin(); it != files.end(); ++it )
    {
        std::string n = norm( it.key() );

        if( n == want || ( n.size() > want.size() && n.compare( n.size() - want.size() - 1, std::string::npos, "/" + want ) == 0 )
            || base( n ) == base( want ) )
        {
            aName = it.key();
            aText = it->is_string() ? it->get<std::string>() : std::string();
            return true;
        }
    }

    return false;
}


/// Pin models from the arguments ({"U1": {ibis: "part.ibs", component, model}, "*": {vdd: 1.8}}) and from the
/// footprints' simulation fields (Sim.Library naming an .ibs file, Sim.Name its component, Sim.Ibis.Model).
static PIN_MODELS pinModels( const PHYSICS& m, const json& a, std::vector<std::string>& notes )
{
    PIN_MODELS  out;
    const json& files = a.contains( "files" ) ? a["files"] : json();

    if( a.contains( "models" ) && a["models"].is_object() )
    {
        for( auto it = a["models"].begin(); it != a["models"].end(); ++it )
        {
            const json& v = *it;
            PIN_SPEC    spec;

            if( !v.is_object() )
            {
                out[it.key()] = spec;
                continue;
            }

            spec.vdd = optNum( v, "vdd" );
            spec.ron = optNum( v, "ron" );
            spec.rise_ns = optNum( v, "rise_ns" );
            spec.c_pf = optNum( v, "c_pf" );
            spec.vih = optNum( v, "vih" );
            spec.vil = optNum( v, "vil" );
            spec.odt = optNum( v, "odt" );
            spec.odt_to = optNum( v, "odt_to" );
            spec.corner = str( v, "corner" );

            if( v.contains( "ibis" ) && !v["ibis"].is_null() && v["ibis"] != false )
            {
                const json& ib = v["ibis"];
                std::string file = ib.is_string() ? ib.get<std::string>() : str( ib, "file" );
                std::string name, text;

                if( !fileText( files, file, name, text ) )
                    throw TOPOLOGY_ERROR( "The IBIS file " + file + " is not in the project: upload it first." );

                PIN_SPEC::IBIS x;
                x.text = text;
                x.file = name;
                x.component = !str( v, "component" ).empty() ? str( v, "component" ) : ib.is_object() ? str( ib, "component" ) : "";
                x.model = !str( v, "model" ).empty() ? str( v, "model" ) : ib.is_object() ? str( ib, "model" ) : "";
                x.pin = !str( v, "pin" ).empty() ? str( v, "pin" ) : ib.is_object() ? str( ib, "pin" ) : "";
                spec.ibis = x;
            }

            out[it.key()] = spec;
        }
    }

    for( const PHYS_FP& f : m.footprints )
    {
        if( out.count( f.ref ) )
            continue;

        auto field = [&]( const char* k )
        {
            for( const auto& [n, v] : f.fields )
                if( n == k )
                    return v;

            return std::string();
        };

        std::string lib = field( "Sim.Library" );

        if( !Rx( lib, R"(\.ibs$)" ) )
            continue;

        std::string name, text;

        if( !fileText( files, lib, name, text ) )
        {
            notes.push_back( f.ref + "'s IBIS file " + lib + " is not in the project, so it is simulated without it." );
            continue;
        }

        PIN_SPEC       spec;
        PIN_SPEC::IBIS x;
        x.text = text;
        x.file = name;
        x.component = field( "Sim.Name" );
        x.model = field( "Sim.Ibis.Model" );
        spec.ibis = x;
        out[f.ref] = spec;
    }

    return out;
}


static json waveFindings( const std::vector<WAVE_FINDING>& fs )
{
    json out = json::array();

    for( const WAVE_FINDING& f : fs )
    {
        json j = { { "level", f.level }, { "rule", f.rule }, { "text", f.text } };

        if( f.at )
            j["at"] = json::array( { f.at->x, f.at->y } );

        if( !f.pin.empty() )
            j["pin"] = f.pin;

        out.push_back( j );
    }

    return out;
}


/// A net's sections (si_topology NetSections), capped at `limit` (80) with more_sections.
static void sectionsJson( json& out, const std::vector<NET_SECTION>& list, const json& a )
{
    if( list.empty() )
        return;

    size_t max = 80;

    if( a.contains( "limit" ) && a["limit"].is_number() )
        max = (size_t) std::max( 1.0, a["limit"].get<double>() );

    json ss = json::array();

    for( size_t i = 0; i < list.size() && i < max; i++ )
    {
        const NET_SECTION& s = list[i];
        json j = { { "what", s.what },
                   { "route", s.route },
                   { "len_mm", s.len },
                   { "z0", s.z0 },
                   { "td_ps", s.tdPs },
                   { "from", json::array( { s.from[0], s.from[1] } ) },
                   { "to", json::array( { s.to[0], s.to[1] } ) } };

        if( !s.layer.empty() )
            j["layer"] = s.layer;

        if( s.width )
            j["width_mm"] = *s.width;

        if( s.stepPct )
            j["step_pct"] = *s.stepPct;

        if( !s.ref.empty() )
            j["ref"] = s.ref;

        ss.push_back( j );
    }

    out["sections"] = ss;

    if( list.size() > max )
        out["more_sections"] = list.size() - max;
}


static json waveformJson( const PHYSICS& m, const json& a )
{
    std::vector<std::string> pmNotes;
    WAVE_OPTIONS             o;
    o.models = pinModels( m, a, pmNotes );
    o.net = str( a, "net" );

    if( o.net.empty() )
        throw TOPOLOGY_ERROR( "Name the net to simulate (net: \"SPI_CLK\")." );

    o.driver = str( a, "driver" );

    if( a.contains( "receivers" ) && a["receivers"].is_array() )
        for( const json& x : a["receivers"] )
            o.receivers.push_back( x.is_string() ? x.get<std::string>() : x.dump() );

    if( optNum( a, "freq_mhz" ) && *optNum( a, "freq_mhz" ) )
        o.freq = *optNum( a, "freq_mhz" ) * 1e6;

    if( optNum( a, "duration_ns" ) && *optNum( a, "duration_ns" ) )
        o.duration = *optNum( a, "duration_ns" ) * 1e-9;

    o.crosstalk = !( a.contains( "crosstalk" ) && a["crosstalk"] == false );

    if( a.contains( "aggressors" ) && a["aggressors"].is_array() )
    {
        o.hasAggressors = true;

        for( const json& x : a["aggressors"] )
            o.aggressors.push_back( x.is_string() ? x.get<std::string>() : x.dump() );
    }

    if( optNum( a, "max_aggressors" ) )
        o.maxAggressors = (int) *optNum( a, "max_aggressors" );

    o.corner = str( a, "corner" );

    WAVE_RESULT r = SiWaveform( m, o );
    json        rx = json::array();

    for( const RX_RESULT& x : r.receivers )
    {
        json j = { { "pin", x.pin },
                   { "model", x.model },
                   { "delay_rise_ns", optJson( x.delayRise ) },
                   { "delay_fall_ns", optJson( x.delayFall ) },
                   { "route_ns", x.routeNs },
                   { "route_mm", x.routeMm },
                   { "vias", x.vias },
                   { "overshoot_v", x.overshoot },
                   { "undershoot_v", x.undershoot },
                   { "ringback_margin_v", optJson( x.ringback ) },
                   { "ringback_margin_fall_v", optJson( x.ringbackFall ) },
                   { "settle_ns", optJson( x.settle ) },
                   { "monotonic", x.monotonic },
                   { "vmax", nanToNull( x.vmax ) },
                   { "vmin", nanToNull( x.vmin ) },
                   { "ok", x.ok } };

        if( x.crosstalkMv )
            j["crosstalk_mv"] = *x.crosstalkMv;

        rx.push_back( j );
    }

    json out = { { "ok", r.ok },
                 { "summary", WaveSummary( r ) },
                 { "net", r.net },
                 { "driver",
                   { { "pin", r.driver.pin },
                     { "model", r.driver.model },
                     { "vdd", r.driver.vdd },
                     { "ron_ohm", optJson( r.driver.ron ) },
                     { "rise_ns", r.driver.rise },
                     { "fall_ns", r.driver.fall },
                     { "source", r.driver.source } } },
                 { "receivers", rx },
                 { "findings", waveFindings( r.findings ) },
                 { "line_sections", r.lines.size() },
                 { "time_step_ps", r.dtPs } };

    if( r.nets.size() > 1 )
        out["nets"] = r.nets;

    sectionsJson( out, r.sections, a );

    if( !r.crosstalk.empty() )
    {
        json xs = json::array();

        for( const XTALK_RESULT& x : r.crosstalk )
            xs.push_back( { { "aggressor", x.aggressor },
                            { "layer", x.layer },
                            { "coupled_mm", x.coupledMm },
                            { "gap_mm", x.gapMm },
                            { "kb", x.kb },
                            { "kf", x.kf },
                            { "next_mv", x.nextMv },
                            { "fext_mv", x.fextMv },
                            { "at_receiver_mv", x.atReceiverMv },
                            { "at", json::array( { x.at.x, x.at.y } ) } } );

        out["crosstalk"] = xs;
    }

    if( !r.stubs.empty() )
    {
        json ss = json::array();

        for( const auto& s : r.stubs )
            ss.push_back( { { "at", s.at }, { "len_mm", s.len }, { "td_ps", s.tdPs }, { "z0", s.z0 } } );

        out["stubs"] = ss;
    }

    if( !r.lines.empty() )
    {
        double lo = INFINITY, hi = -INFINITY;

        for( const auto& l : r.lines )
        {
            lo = std::min( lo, l.z0 );
            hi = std::max( hi, l.z0 );
        }

        out["impedance_ohm"] = json::array( { lo, hi } );
    }

    std::vector<std::string> notes = pmNotes;
    notes.insert( notes.end(), r.notes.begin(), r.notes.end() );
    out["notes"] = notes;

    if( a.value( "waves", false ) )
    {
        json series = json::array();

        for( const WAVE_SERIES& s : r.waves.series )
            series.push_back( { { "name", s.name }, { "v", s.v }, { "dashed", s.dashed } } );

        out["waves"] = { { "t", r.waves.t },
                         { "series", series },
                         { "vih", r.waves.vih },
                         { "vil", r.waves.vil },
                         { "vdd", r.waves.vdd } };

        if( r.xtalkWave )
            out["xtalk_wave"] = { { "t", r.xtalkT }, { "v", r.xtalkV } };
    }

    return out;
}


static json amiJson( const AMI_PARAMS& p )
{
    json params = json::object();

    for( const auto& [k, v] : p.params )
        params[k] = std::holds_alternative<double>( v ) ? json( std::get<double>( v ) )
                                                         : json( std::get<std::string>( v ) );

    json j = { { "kind", p.kind }, { "params", params }, { "notes", p.notes } };

    if( p.ffe )
        j["ffe"] = *p.ffe;

    if( p.ctleDb )
        j["ctle_db"] = *p.ctleDb;

    if( p.dfeTaps )
        j["dfe_taps"] = *p.dfeTaps;

    if( p.dfeLimit )
        j["dfe_limit"] = *p.dfeLimit;

    if( !p.executable.empty() )
        j["executable"] = p.executable;

    return j;
}


static json channelJson( const PHYSICS& m, const json& a )
{
    std::vector<std::string> pmNotes;
    CHANNEL_OPTIONS          o;
    const json&              files = a.contains( "files" ) ? a["files"] : json();
    o.models = pinModels( m, a, pmNotes );
    o.net = str( a, "net" );
    o.driver = str( a, "driver" );
    o.receiver = str( a, "receiver" );

    if( o.receiver.empty() && a.contains( "receivers" ) && a["receivers"].is_array() && !a["receivers"].empty()
        && a["receivers"][0].is_string() )
        o.receiver = a["receivers"][0].get<std::string>();

    o.corner = str( a, "corner" );
    o.rateGbps = optNum( a, "rate_gbps" );

    if( optNum( a, "dfe_taps" ) )
        o.dfeTaps = (int) *optNum( a, "dfe_taps" );

    o.dfeLimit = optNum( a, "dfe_limit" );

    if( optNum( a, "prbs" ) )
        o.prbs = (int) *optNum( a, "prbs" );

    if( optNum( a, "bits" ) )
        o.bits = (int) *optNum( a, "bits" );

    o.rjPs = optNum( a, "rj_ps" );
    o.djUi = optNum( a, "dj_ui" );
    o.noiseMv = optNum( a, "noise_mv" );
    o.ber = optNum( a, "ber" );

    if( a.contains( "ffe" ) )
    {
        if( a["ffe"] == "auto" )
            o.ffeAuto = true;
        else if( a["ffe"].is_array() )
        {
            std::vector<double> c;

            for( const json& x : a["ffe"] )
                c.push_back( x.is_number() ? x.get<double>() : NAN );

            o.ffe = c;
        }
    }

    if( a.contains( "ctle_db" ) )
    {
        if( a["ctle_db"] == "auto" )
            o.ctleAuto = true;
        else if( a["ctle_db"].is_number() )
            o.ctleDb = a["ctle_db"].get<double>();
    }

    if( a.contains( "mask" ) )
    {
        if( a["mask"].is_string() )
            o.maskName = a["mask"].get<std::string>();
        else if( a["mask"].is_object() )
            o.mask = EYE_MASK{ num( a["mask"], "height_mv", 0 ), num( a["mask"], "width_ui", 0 ), str( a["mask"], "source" ) };
    }

    if( a.contains( "diff" ) && a["diff"].is_boolean() )
        o.diff = a["diff"].get<bool>();

    for( const char* k : { "tx_ami", "rx_ami" } )
    {
        std::string want = str( a, k );

        if( want.empty() )
            continue;

        std::string name, text;

        if( !fileText( files, want, name, text ) )
            throw TOPOLOGY_ERROR( "The AMI file " + want + " is not in the project: upload it first." );

        ( std::string( k ) == "tx_ami" ? o.txAmi : o.rxAmi ) = text;
    }

    if( !str( a, "touchstone" ).empty() )
    {
        std::string want = str( a, "touchstone" ), name, text;

        if( !fileText( files, want, name, text ) )
            throw TOPOLOGY_ERROR( "The Touchstone file " + want
                                  + " is not in the project: upload it, or make one with simulate_em output "
                                    "\"touchstone\"." );

        o.touchstone = text;
        o.touchstoneName = name;

        if( a.contains( "ports" ) && a["ports"].is_array() )
            for( const json& x : a["ports"] )
                o.ports.push_back( x.is_number() ? x.get<int>() : 0 );
    }

    if( o.net.empty() && o.touchstone.empty() )
        throw TOPOLOGY_ERROR( "Name the net (or the pair's positive net) to analyse, or pass a Touchstone file." );

    if( o.net.empty() )
        o.net = o.touchstoneName;

    EYE_RESULT r = SiChannel( &m, o );
    json       fs = json::array();

    for( const auto& f : r.findings )
        fs.push_back( { { "level", f.level }, { "text", f.text } } );

    json ins = json::array();

    for( size_t i = 0; i < r.insertion.fGhz.size(); i += 20 )
        ins.push_back( { { "ghz", r.insertion.fGhz[i] },
                         { "db", i < r.insertion.db.size() ? json( r.insertion.db[i] ) : json( nullptr ) } } );

    std::vector<std::string> notes = pmNotes;
    notes.insert( notes.end(), r.notes.begin(), r.notes.end() );

    json out = { { "ok", r.pass },
                 { "summary", ChannelSummary( r ) },
                 { "net", r.net },
                 { "driver", r.driver },
                 { "receiver", r.receiver },
                 { "rate_gbps", r.rateGbps },
                 { "ui_ps", r.uiPs },
                 { "differential", r.differential },
                 { "source", r.source },
                 { "loss_db_nyquist", r.lossDbNyquist },
                 { "equalisation",
                   { { "ffe", r.equalisation.ffe }, { "ctle_db", r.equalisation.ctleDb }, { "dfe", r.equalisation.dfe } } },
                 { "eye",
                   { { "height_mv", r.eye.heightMv },
                     { "width_ui", r.eye.widthUi },
                     { "width_ps", r.eye.widthPs },
                     { "height_at_ber_mv", r.eye.heightAtBerMv },
                     { "width_at_ber_ui", r.eye.widthAtBerUi },
                     { "centre_ps", r.eye.centrePs },
                     { "level_mv", json::array( { r.eye.level[0], r.eye.level[1] } ) } } },
                 { "mask", { { "height_mv", r.mask.heightMv }, { "width_ui", r.mask.widthUi }, { "source", r.mask.source } } },
                 { "pass", r.pass },
                 { "margin", { { "height_mv", r.marginHeightMv }, { "width_ui", r.marginWidthUi } } },
                 { "interface", r.interfaceName },
                 { "termination", r.termination },
                 { "offset_mv", r.offsetMv },
                 { "findings", fs },
                 { "notes", notes },
                 { "pulse", { { "cursor_ps", r.pulse.cursorPs }, { "main_mv", r.pulse.mainMv }, { "isi_mv", r.pulse.isiMv } } },
                 { "insertion_db", ins } };

    if( !r.partner.empty() )
        out["partner"] = r.partner;

    sectionsJson( out, r.sections, a );

    if( r.routeMm )
        out["route_mm"] = *r.routeMm;

    if( r.routeNs )
        out["route_ns"] = *r.routeNs;

    if( r.amiTx || r.amiRx )
    {
        json ami = json::object();

        if( r.amiTx )
            ami["tx"] = amiJson( *r.amiTx );

        if( r.amiRx )
            ami["rx"] = amiJson( *r.amiRx );

        out["ami"] = ami;
    }

    if( a.value( "waves", false ) )
    {
        out["density"] = { { "nx", r.density.nx },
                           { "ny", r.density.ny },
                           { "v0", r.density.v0 },
                           { "v1", r.density.v1 },
                           { "counts", r.density.counts } };
        out["pulse"]["t_ps"] = r.pulse.tPs;
        out["pulse"]["v"] = r.pulse.v;
        out["insertion"] = { { "f_ghz", r.insertion.fGhz }, { "db", r.insertion.db } };
    }

    return out;
}


static json ddrJson( const PHYSICS& m, const json& a )
{
    std::vector<std::string> pmNotes;
    DDR_OPTIONS              o;
    o.models = pinModels( m, a, pmNotes );
    o.family = str( a, "family" );
    o.rateMts = optNum( a, "rate_mts" );
    o.controller = str( a, "controller" );

    if( a.contains( "memories" ) && a["memories"].is_array() )
        for( const json& x : a["memories"] )
            o.memories.push_back( x.is_string() ? x.get<std::string>() : x.dump() );

    o.dqDqsPs = optNum( a, "dq_dqs_ps" );
    o.addrCkPs = optNum( a, "addr_ck_ps" );
    o.pairPs = optNum( a, "pair_ps" );
    o.tDsPs = optNum( a, "t_ds_ps" );
    o.tDhPs = optNum( a, "t_dh_ps" );
    o.tIsPs = optNum( a, "t_is_ps" );
    o.tIhPs = optNum( a, "t_ih_ps" );
    o.controllerSkewPs = optNum( a, "controller_skew_ps" );
    o.simulate = !( a.contains( "simulate" ) && a["simulate"] == false );

    DDR_RESULT               r = DdrTiming( m, o );
    std::vector<std::string> summary = DdrSummary( r );
    std::vector<DDR_CHECK>   checks = r.checks;
    std::stable_sort( checks.begin(), checks.end(),
                      []( const DDR_CHECK& p, const DDR_CHECK& q ) { return p.marginPs - q.marginPs < 0; } );

    if( checks.size() > 60 )
        checks.resize( 60 );

    size_t max = (size_t) num( a, "max_findings", 40 );
    json   cs = json::array(), fs = json::array(), ns = json::array();

    for( const DDR_CHECK& c : checks )
    {
        json j = { { "check", c.check },   { "group", c.group },       { "value_ps", c.valuePs },
                   { "limit_ps", c.limitPs }, { "margin_ps", c.marginPs }, { "ok", c.ok } };

        if( !c.memory.empty() )
            j["memory"] = c.memory;

        if( !c.worst.empty() )
            j["worst"] = c.worst;

        cs.push_back( j );
    }

    for( size_t i = 0; i < r.findings.size() && i < max; i++ )
        fs.push_back( { { "level", r.findings[i].level }, { "text", r.findings[i].text } } );

    for( const DDR_NET& n : r.nets )
    {
        std::string flight;
        json        route = json::array();

        for( size_t i = 0; i < n.to.size(); i++ )
        {
            flight += ( i ? ", " : "" ) + n.to[i].memory + " " + Js( n.to[i].flightNs ? *n.to[i].flightNs : n.to[i].routeNs );
            route.push_back( n.to[i].routeMm );
        }

        json j = { { "net", n.net }, { "group", n.group }, { "flight_ns", flight }, { "route_mm", route } };

        if( n.lane )
            j["lane"] = *n.lane;

        if( n.quality )
            j["quality_ok"] = n.quality->ok;

        ns.push_back( j );
    }

    json timing = { { "t_ds_ps", r.timing.tDs },
                    { "t_dh_ps", r.timing.tDh },
                    { "t_is_ps", r.timing.tIs },
                    { "t_ih_ps", r.timing.tIh },
                    { "source", r.timing.source } };

    if( r.timing.dqMaskUi )
        timing["dq_mask_ui"] = *r.timing.dqMaskUi;

    std::vector<std::string> notes = pmNotes;
    notes.insert( notes.end(), r.notes.begin(), r.notes.end() );

    return { { "ok", r.ok },           { "summary", summary },       { "family", r.family },
             { "rate_mts", r.rateMts }, { "ui_ps", r.uiPs },          { "tck_ps", r.tckPs },
             { "controller", r.controller }, { "memories", r.memories }, { "timing", timing },
             { "checks", cs },         { "findings", fs },           { "nets", ns },
             { "notes", notes } };
}


// ---------------------------------------------------------------- AC impedance (integrity-run.ts simulatePower mode "ac")

static json pdnJson( const PHYSICS& m, const json& a )
{
    std::vector<std::string> nets;
    std::string              named = str( a, "net" );

    if( !named.empty() )
        nets.push_back( named );
    else
        nets = SupplyNets( m );

    if( nets.empty() )
        throw ANALYSIS_ERROR( "The board has no supply net to analyse (3V3, +5V, VBUS …). Name the net." );

    if( nets.size() > 1 && named.empty() )
    {
        std::string list;

        for( size_t i = 0; i < nets.size() && i < 8; i++ )
            list += ( i ? ", " : "" ) + Bare( nets[i] );

        throw ANALYSIS_ERROR( "mode ac looks at one net: name it (" + list + ")." );
    }

    PDN_OPTIONS o;
    o.net = nets[0];
    o.targetOhm = optNum( a, "target_ohm" );
    o.volts = optNum( a, "volts" );
    o.ripplePct = optNum( a, "ripple_pct" );
    o.transientA = a.contains( "transient_a" ) && !a["transient_a"].is_null() ? optNum( a, "transient_a" )
                                                                               : optNum( a, "current" );
    o.load = str( a, "load" );
    o.vrmR = optNum( a, "vrm_r" );
    o.vrmLnH = optNum( a, "vrm_l_nh" );
    o.fMin = optNum( a, "f_min" );
    o.fMax = optNum( a, "f_max" );
    o.suggest = !( a.contains( "suggest" ) && a["suggest"] == false );

    if( a.contains( "add" ) && a["add"].is_array() )
    {
        for( const json& x : a["add"] )
        {
            PDN_ADD ad;
            ad.value = x.contains( "value" ) ? ( x["value"].is_string() ? x["value"].get<std::string>() : Js( x["value"].get<double>() ) ) : "";
            ad.package = str( x, "package" );
            ad.count = x.contains( "count" ) && x["count"].is_number() ? x["count"].get<int>() : 1;
            o.add.push_back( ad );
        }
    }

    PDN_RESULT r = PdnAc( m, o );
    json       out = { { "net", r.net }, { "volts", nanToNull( r.volts ) }, { "target_ohm", r.targetOhm },
                       { "load", r.load }, { "ok", r.ok } };

    if( r.plane )
        out["plane"] = { { "layer", r.plane->layer }, { "ground", r.plane->ground }, { "h_mm", r.plane->hMm },
                         { "er", r.plane->er },       { "area_mm2", r.plane->areaMm2 }, { "c_nf", r.plane->cNf } };
    else
        out["plane"] = nullptr;

    json over = json::array(), peaks = json::array(), caps = json::array();

    for( const PDN_OVER& q : r.over )
        over.push_back( PdnHz( q.fromHz ) + " to " + PdnHz( q.toHz ) + ", peak " + Js( q.peakOhm ) + " Ω at " + PdnHz( q.atHz ) );

    for( const auto& [hz, ohm] : r.peaks )
        peaks.push_back( Js( ohm ) + " Ω at " + PdnHz( hz ) );

    for( const PDN_CAP& c : r.caps )
        caps.push_back( { { "ref", c.ref },           { "value", c.valueF },        { "package", c.package },
                          { "esr_ohm", c.esr },       { "esl_nh", c.eslNh },        { "mount_nh", c.mountNh },
                          { "spread_nh", c.spreadNh }, { "resonance", PdnHz( c.srfHz ) },
                          { "from_load_mm", c.distanceMm } } );

    out["over_target"] = over;
    out["anti_resonances"] = peaks;
    out["capacitors"] = caps;

    if( !r.suggestions.empty() )
    {
        json ss = json::array();

        for( const PDN_SUGGESTION& g : r.suggestions )
            ss.push_back( { { "value", g.value }, { "package", g.package }, { "count", g.count }, { "why", g.why } } );

        out["suggestions"] = ss;
    }

    if( r.okAfter )
        out["meets_target_with_suggestions"] = *r.okAfter;

    if( !r.notes.empty() )
        out["notes"] = r.notes;

    if( a.value( "waves", false ) )
    {
        out["freqs"] = r.freqs;
        out["z"] = r.z;
        out["z_after"] = r.zAfter ? json( *r.zAfter ) : json( nullptr );
    }

    return out;
}



// ---- Inspect > Manufacturing Checks, Clearance Matrix, Off-Grid Items, Reliability Analysis

static json dfaJson( const PHYSICS& m, const json& a )
{
    DFA_OPTIONS o;
    auto        flag = [&]( const char* aSnake, const char* aCamel, bool aDefault )
    {
        if( a.contains( aSnake ) && a[aSnake].is_boolean() )
            return a[aSnake].get<bool>();

        if( a.contains( aCamel ) && a[aCamel].is_boolean() )
            return a[aCamel].get<bool>();

        return aDefault;
    };

    o.partToEdge = a.contains( "partToEdge" ) ? num( a, "partToEdge", o.partToEdge ) : num( a, "part_to_edge", o.partToEdge );
    o.viaInPad = flag( "via_in_pad", "viaInPad", o.viaInPad );
    o.tombstone = flag( "tombstone", "tombstone", o.tombstone );
    o.fiducials = flag( "fiducials", "fiducials", o.fiducials );
    o.twoSided = flag( "two_sided", "twoSided", o.twoSided );

    if( a.contains( "printed" ) && a["printed"].is_object() )
    {
        PRINTED_SETTINGS ps;
        ps.enabled = true;
        ps.layer = a["printed"].value( "layer", ps.layer );
        ps.margin = num( a["printed"], "margin", ps.margin );
        o.printed = ps;
    }

    json list = json::array();

    for( const DFA_FINDING& f : DfaFindings( m, o ) )
    {
        json j = { { "code", f.code }, { "severity", f.severity }, { "message", f.message },
                   { "x", f.x }, { "y", f.y }, { "ids", f.ids } };

        if( !f.ref.empty() )
            j["ref"] = f.ref;

        list.push_back( j );
    }

    return { { "findings", list } };
}


static json offGridJson( const PHYSICS& m, const json& a )
{
    if( !m.board )
        return { { "error", "The off-grid finder reads the board itself." } };

    OFF_GRID_OPTIONS o;
    const json       g = a.contains( "grid" ) ? a["grid"] : json( 0.0 );

    if( g.is_array() && g.size() >= 2 )
    {
        o.gx = g[0].get<double>();
        o.gy = g[1].get<double>();
    }
    else if( g.is_number() )
    {
        o.gx = o.gy = g.get<double>();
    }

    if( a.contains( "origin" ) && a["origin"].is_array() && a["origin"].size() >= 2 )
    {
        o.hasOrigin = true;
        o.ox = a["origin"][0].get<double>();
        o.oy = a["origin"][1].get<double>();
    }

    o.tolerance = num( a, "tolerance", o.tolerance );
    o.footprints = a.value( "footprints", true );
    o.vias = a.value( "vias", true );
    o.tracks = a.value( "tracks", true );
    o.graphics = a.value( "graphics", false );

    OFF_GRID_REPORT r = OffGridReport( m.board, o );
    json            rows = json::array();

    for( const OFF_GRID_ROW& row : r.rows )
    {
        json j = { { "id", row.id }, { "kind", row.kind }, { "name", row.name }, { "x", row.x }, { "y", row.y },
                   { "dx", row.dx }, { "dy", row.dy } };

        if( !row.layer.empty() )
            j["layer"] = row.layer;

        rows.push_back( j );
    }

    return { { "rows", rows }, { "checked", r.checked }, { "grid", { r.gx, r.gy } }, { "origin", { r.ox, r.oy } } };
}


static json reliabilityJson( const PHYSICS& m, const json& a )
{
    if( !m.board )
        return { { "error", "The reliability prediction reads the board itself." } };

    REL_OPTIONS o;

    if( a.contains( "ambient_c" ) && a["ambient_c"].is_number() )
        o.ambientC = a["ambient_c"].get<double>();

    o.environment = a.value( "environment", std::string() );

    if( a.contains( "mission_h" ) && a["mission_h"].is_number() )
        o.missionH = a["mission_h"].get<double>();

    if( a.contains( "target_mtbf_h" ) && a["target_mtbf_h"].is_number() )
        o.targetMtbfH = a["target_mtbf_h"].get<double>();

    if( a.contains( "overrides" ) && a["overrides"].is_object() )
    {
        for( auto& [k, v] : a["overrides"].items() )
        {
            if( v.is_number() )
                o.overrides[k] = v.get<double>();
        }
    }

    REL_RESULT r = Reliability( ReliabilityParts( m.board ), o );
    json       byClass = json::array(), rows = json::array(), fs = json::array();

    for( const REL_CLASS_ROW& c : r.byClass )
        byClass.push_back( { { "class", c.cls }, { "parts", c.parts }, { "fit", c.fit }, { "share", c.share } } );

    for( const REL_ROW& x : r.rows )
    {
        rows.push_back( { { "ref", x.ref }, { "class", x.cls }, { "base_fit", x.baseFit }, { "pi_t", x.piT },
                          { "pi_e", x.piE }, { "joints", x.joints }, { "fit", x.fit }, { "share", x.share },
                          { "source", x.source } } );
    }

    for( const REL_FINDING& f : r.findings )
    {
        json j = { { "rule", f.rule }, { "level", f.level }, { "message", f.message } };

        if( !f.items.empty() )
            j["items"] = f.items;

        fs.push_back( j );
    }

    return { { "parts", r.parts }, { "fit", r.fit }, { "mtbf_h", nanToNull( r.mtbfH ) },
             { "mtbf_years", nanToNull( r.mtbfYears ) }, { "mission_h", r.missionH },
             { "reliability", r.reliability }, { "ambient_c", r.ambientC }, { "environment", r.environment },
             { "by_class", byClass }, { "rows", rows }, { "skipped", r.skipped }, { "findings", fs } };
}


static json optMm( const std::optional<double>& v )
{
    return v ? json( *v ) : json( nullptr );
}


static json fabRulesJson( const json& a )
{
    std::string dru = a.value( "dru", std::string() );
    const FAB_PROCESS* proc = FabById( a.value( "process", std::string() ) );

    if( !proc )
        proc = AppliedFab( dru );

    if( !proc )
        proc = &SuggestProcess( (int) num( a, "copper_layers", 2 ), a.value( "hint", std::string() ) );

    std::map<std::string, double> rules;

    if( a.contains( "rules" ) && a["rules"].is_object() )
    {
        for( auto& [k, v] : a["rules"].items() )
        {
            if( v.is_number() )
                rules[k] = v.get<double>();
        }
    }

    double spacing = num( a, "part_spacing", 0 );
    json   caps = json::array();

    for( const CAP_ROW& r : CapRows( *proc, rules ) )
    {
        caps.push_back( { { "key", r.key }, { "label", r.label }, { "value", optMm( r.value ) },
                          { "current", optMm( r.current ) }, { "tighter", r.tighter } } );
    }

    json processes = json::array();

    for( const FAB_PROCESS& p : FabProcesses() )
        processes.push_back( { { "id", p.id }, { "name", p.name } } );

    std::string block = FabRules( *proc, spacing );
    return { { "process", proc->id }, { "processes", processes }, { "caps", caps }, { "block", block },
             { "dru", WithFabBlock( dru, block ) } };
}


static json matrixJson( const json& a )
{
    std::string dru = a.value( "dru", std::string() );
    json        cells = json::array();

    for( const MATRIX_CELL& c : ReadMatrix( dru ) )
        cells.push_back( { { "a", c.a }, { "b", c.b }, { "mm", c.mm } } );

    json out = { { "cells", cells } };

    if( a.contains( "set" ) && a["set"].is_array() )
    {
        std::vector<MATRIX_CELL> next;

        for( const json& c : a["set"] )
            next.push_back( { c.value( "a", std::string() ), c.value( "b", std::string() ), num( c, "mm", 0 ) } );

        out["rules"] = MatrixRules( next );
        out["dru"] = WithMatrix( dru, next );
    }

    return out;
}


static json printedJson( const PHYSICS& m, const json& a )
{
    if( !m.board )
        return { { "error", "The printed electronics check reads the board itself." } };

    PRINTED_SETTINGS s;
    s.enabled = true;
    s.layer = a.value( "layer", s.layer );
    s.margin = num( a, "margin", s.margin );

    json list = json::array();

    for( const CROSSING& c : Crossovers( m.board, s ) )
    {
        list.push_back( { { "x", c.x }, { "y", c.y }, { "layers", c.layers }, { "nets", c.nets },
                          { "ids", c.ids }, { "half", c.half }, { "covered", c.covered } } );
    }

    json patches = json::array();

    for( const PATCH& p : DielectricPatches( m.board, s ) )
        patches.push_back( { p.x0, p.y0, p.x1, p.y1 } );

    return { { "crossings", list }, { "patches", patches } };
}


static json ruleSetsJson( const json& a )
{
    std::string dru = a.value( "dru", std::string() );
    auto        setsOf = []( const std::string& aText )
    {
        json out = json::array();

        for( const RULE_SET& s : RuleSets( aText ) )
        {
            out.push_back( { { "name", s.name }, { "kind", s.kind }, { "enabled", s.enabled },
                             { "rules", s.rules }, { "body", s.body } } );
        }

        return out;
    };

    json out = { { "sets", setsOf( dru ) } };

    if( a.contains( "names" ) && a["names"].is_array() )
        out["set_text"] = RuleSetText( dru, a["names"].get<std::vector<std::string>>() );

    if( a.contains( "edit" ) && a["edit"].is_object() )
    {
        const json&   e = a["edit"];
        RULE_SET_EDIT ed;
        ed.set = e.value( "set", std::string() );
        ed.create = e.value( "create", false );
        ed.remove = e.value( "remove", false );
        ed.dropRules = e.value( "dropRules", e.value( "drop_rules", false ) );

        if( e.contains( "rules" ) && e["rules"].is_array() )
            ed.rules = e["rules"].get<std::vector<std::string>>();

        if( e.contains( "rename" ) && e["rename"].is_string() )
            ed.rename = e["rename"].get<std::string>();

        if( e.contains( "enabled" ) && e["enabled"].is_boolean() )
            ed.enabled = e["enabled"].get<bool>();

        try
        {
            std::string next = EditRuleSets( dru, ed );
            out["dru"] = next;
            out["sets"] = setsOf( next );
        }
        catch( const RULE_SET_ERROR& err )
        {
            out["edit_error"] = err.what();
        }
    }

    return out;
}


json EmJson( const PHYSICS& aPhys, const json& aRequest )
{
    if( !aPhys.board )
        return { { "error", "The EM model reads the board's copper, so it needs the board itself." } };

    EM_PLAN     plan = EmModel( aPhys.board, aPhys, EmOptionsFromJson( aRequest ) );
    std::string engine = aRequest.value( "engine", std::string( "auto" ) );
    const json& m = plan.model;
    json        out = { { "simulated", plan.what }, { "notes", plan.notes }, { "model", m } };

    if( plan.circuit )
        out["circuit"] = FeedCircuitJson( *plan.circuit );

    if( aRequest.value( "model_only", false ) )
        return out;

    if( m["mode"] == "line" && engine != "openems" )
    {
        if( plan.circuit )
        {
            out["answer"] = EmLineAnswer( plan );
            return out;
        }

        if( engine == "line" )
        {
            throw ANALYSIS_ERROR( "The feed could not be followed from the source pad to the second port track by "
                                  "track, so it cannot be solved as a line; engine \"openems\" solves it in 3D." );
        }
    }

    if( m["mode"] != "line" && engine == "line" )
    {
        throw ANALYSIS_ERROR( "An antenna radiates: only the 3D solve (openEMS) can say how well. Leave engine out, "
                              "or pass \"openems\"." );
    }

    // the 3D solve runs where openEMS is: the caller sends "model" to it
    out["needs_3d"] = true;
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
        // the kinds that measure the board with KiCad's own code (length calculation, chain topology)
        if( aRequest.value( "kind", std::string() ) == "constraint_manager" )
            return CM::ConstraintManagerJson( const_cast<BOARD*>( aBoard ), aRequest );

        // the kinds that read footprint graphics (courtyards, fabrication outlines, fields) and rule areas
        if( aRequest.value( "kind", std::string() ) == "body_clearance" )
            return BodyClearanceJson( aBoard, aRequest );

        // the 3D thermal simulation stands the parts' bodies on the board (it reads their 3D models and fields)
        if( aRequest.value( "kind", std::string() ) == "thermal3d" )
        {
            // powers, limits and rail currents worked out from the design when the request leaves them out
            json rq = aRequest;
            FillAnalysisInputs( *ReadBoard( aBoard ), rq );
            json out = Thermal3dJson( aBoard, rq );

            if( rq.contains( "auto_filled" ) && out.is_object() )
                out["auto_filled"] = rq["auto_filled"];

            return out;
        }
        // Tools > Enclosure from Board: the case fitted to the outline, holes and edge parts, as a recipe of solids
        if( aRequest.value( "kind", std::string() ) == "enclosure" )
            return EnclosureJson( aBoard, aRequest );

        // the route planners read the board itself (footprints, pads, net classes), not the physics model
        if( aRequest.value( "kind", std::string() ) == "bga_fanout" )
            return BgaFanoutJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "retrace" )
            return RetraceJson( const_cast<BOARD*>( aBoard ), aRequest );

        // Tune Match Group plans on a copy of the board and answers with the wire changes
        if( aRequest.value( "kind", std::string() ) == "tune_group" )
            return TuneGroupJson( aBoard, aRequest );

        // the Tools menu's plans (Testpoint Manager, Optimize Pin and Gate Swaps, Auto Place Footprints)
        if( aRequest.value( "kind", std::string() ) == "testpoints" )
            return TestpointsJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "pin_swap" )
            return PinSwapJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "autoplace" )
            return AutoplaceJson( aBoard, aRequest );

        // the autorouter (router/route.ts in the shared core)
        if( aRequest.value( "kind", std::string() ) == "autoroute" )
            return AR::AutorouteJson( aBoard, aRequest );

        // Route > Route Planner: the router's picture of the open connections, nothing laid (ar_router_planner.cpp)
        if( aRequest.value( "kind", std::string() ) == "route_plan" )
            return AR::RoutePlanJson( aBoard, aRequest );

        // View > Main Path View: the ratsnest between the main devices, small parts folded away (main_paths.cpp)
        if( aRequest.value( "kind", std::string() ) == "main_paths" )
            return MainPathsJson( aBoard, aRequest );

        // Sketch Route, Route Bus and Sketch Placement (sketch_route.cpp)
        if( aRequest.value( "kind", std::string() ) == "sketch_route" )
            return SketchRouteJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "sketch_place" )
            return SketchPlaceJson( aBoard, aRequest );

        // hand routing by the numbers (hand_route.cpp): nothing here searches for a route
        if( aRequest.value( "kind", std::string() ) == "bga_streets" )
            return BgaStreetsJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "planar_order" )
            return PlanarOrderJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "lanes" )
            return LanesJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "pour_islands" )
            return PourIslandsJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "tune_flight" )
            return TuneFlightJson( aBoard, aRequest );

        // ActiveRoute: picked connections routed at once, group by group (active_route.cpp)
        if( aRequest.value( "kind", std::string() ) == "active_route" )
            return ActiveRouteJson( aBoard, aRequest );

        // Tools > Reuse Past Layout: a chip's cluster on another board, applied to the same chip here (layout_reuse.cpp)
        if( aRequest.value( "kind", std::string() ) == "layout_reuse" )
            return LayoutReuseJson( aBoard, aRequest );

        // Tools > Layout Candidates: Auto Place several ways, each scored and drawn (layout_candidates.cpp)
        if( aRequest.value( "kind", std::string() ) == "layout_candidates" )
            return LayoutCandidatesJson( aBoard, aRequest );

        // design assertions: the checks a requirement carries, measured on the board (design_assertions.cpp)
        if( aRequest.value( "kind", std::string() ) == "design_assertions" )
            return DesignAssertionsJson( aBoard, aRequest );

        // the price and stock chip of the selected part (common/collab/vendor_bom.cpp PriceChip)
        if( aRequest.value( "kind", std::string() ) == "price_chip" )
            return PriceChipJson( aBoard, aRequest );

        // the bill of materials with vendor parts (common/collab/vendor_bom.cpp, the BOM dialogs' core)
        if( aRequest.value( "kind", std::string() ) == "vendor_bom" )
            return VendorBomJson( aBoard, aRequest );

        // File > Fabrication Outputs > Panelize (panelize.cpp)
        if( aRequest.value( "kind", std::string() ) == "panelize" )
            return PanelizeJson( aBoard, aRequest );

        // Edit > Align Vias and Holes to Part Centres, and the board's areas (board_extras.cpp)
        if( aRequest.value( "kind", std::string() ) == "align_centres" )
            return AlignCentresJson( aBoard, aRequest );

        if( aRequest.value( "kind", std::string() ) == "board_areas" )
            return BoardAreasJson( aBoard, aRequest );

        std::unique_ptr<PHYSICS> phys = ReadBoard( aBoard );
        return RunAnalysisJson( *phys, aRequest );
    }
    catch( const ANALYSIS_ERROR& e )
    {
        return { { "error", e.what() } };
    }
}


json RunAnalysisJson( const PHYSICS& aPhys, const json& aRequestIn )
{
    try
    {
        const PHYSICS*           phys = &aPhys;
        std::string              kind = aRequestIn.value( "kind", std::string() );
        bool                     withMaps = aRequestIn.value( "maps", false );

        // the parts' power, the rails' loads and the DDR rate worked out from the design (design_inputs.cpp)
        // when the request leaves them out; "auto": false turns this off
        if( kind == "design_inputs" )
            return DesignInputsJson( *phys, aRequestIn );

        if( ( kind == "thermal" || kind == "ir_drop" || kind == "pdn_ac" || kind == "ddr_timing" )
            && aRequestIn.value( "auto", true ) != false )
        {
            json rq = aRequestIn;
            FillAnalysisInputs( *phys, rq );
            rq["auto"] = false;
            json out = RunAnalysisJson( *phys, rq );

            if( rq.contains( "auto_filled" ) && out.is_object() && !out.contains( "error" ) )
                out["auto_filled"] = rq["auto_filled"];

            return out;
        }

        const json& aRequest = aRequestIn;

        if( kind == "ir_drop" )
            return irJson( IrDrop( *phys, irOptions( aRequest ) ), withMaps );

        if( kind == "thermal" )
            return thermalJson( ThermalMap( *phys, thermalOptions( aRequest ) ), withMaps );

        if( kind == "supply_nets" )
            return { { "nets", SupplyNets( *phys ) } };

        // Inspect > Analyze Point: the stackup, line, DC drop, temperature and signal path at one point
        // (point_probe.cpp; it fills its own design inputs, and reads the thermal options as "thermal" does)
        if( kind == "point_probe" )
            return PointProbe( *phys, aRequest, thermalOptions );

        if( kind == "si_check" )
            return SiJson( SiCheck( *phys, siOptions( aRequest ) ) );

        if( kind == "si_waveform" )
            return waveformJson( *phys, aRequest );

        if( kind == "si_channel" )
            return channelJson( *phys, aRequest );

        if( kind == "ddr_timing" )
            return ddrJson( *phys, aRequest );

        if( kind == "pdn_ac" )
            return pdnJson( *phys, aRequest );

        if( kind == "em" )
            return EmJson( *phys, aRequest );

        if( kind == "dfa" )
            return dfaJson( *phys, aRequest );

        if( kind == "off_grid" )
            return offGridJson( *phys, aRequest );

        if( kind == "reliability" )
            return reliabilityJson( *phys, aRequest );

        if( kind == "fab_rules" )
            return fabRulesJson( aRequest );

        if( kind == "clearance_matrix" )
            return matrixJson( aRequest );

        if( kind == "printed" )
            return printedJson( *phys, aRequest );

        if( kind == "rule_sets" )
            return ruleSetsJson( aRequest );

        return { { "error", "Unknown analysis \"" + kind
                                    + "\": design_inputs, ir_drop, thermal, si_check, si_waveform, si_channel, ddr_timing, pdn_ac, em, "
                                      "dfa, off_grid, reliability, fab_rules, point_probe, clearance_matrix, printed, rule_sets, constraint_manager, body_clearance, thermal3d, enclosure, bga_fanout, retrace, tune_group, testpoints, pin_swap, autoplace, autoroute, route_plan, main_paths, sketch_route, sketch_place, active_route, bga_streets, planar_order, lanes, pour_islands, tune_flight, panelize, align_centres, board_areas, layout_reuse, layout_candidates, design_assertions, price_chip or supply_nets." } };
    }
    catch( const ANALYSIS_ERROR& e )
    {
        return { { "error", e.what() } };
    }
}


json AnalysisKinds()
{
    // keep in step with RunAnalysisJson above: the web editor asks the engine only for the kinds listed here
    return json::array( { "design_inputs", "ir_drop", "thermal", "point_probe", "supply_nets", "si_check", "si_waveform", "si_channel", "ddr_timing",
                          "pdn_ac", "em", "dfa", "off_grid", "reliability", "fab_rules", "clearance_matrix", "printed", "rule_sets",
                          "constraint_manager", "body_clearance", "enclosure", "bga_fanout", "retrace", "tune_group", "testpoints",
                          "pin_swap", "autoplace", "autoroute", "route_plan", "main_paths", "vendor_bom", "thermal3d", "sketch_route", "sketch_place", "active_route",
                          "panelize", "align_centres", "board_areas", "bga_streets", "planar_order", "lanes", "pour_islands",
                          "tune_flight", "layout_reuse", "price_chip", "layout_candidates", "design_assertions" } );
}

} // namespace ANALYSIS
