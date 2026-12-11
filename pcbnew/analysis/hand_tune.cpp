/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 3
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * @file hand_tune.cpp
 * Tune a group of nets to one flight time in one call (the "tune_flight" analysis): a byte to its strobe, an address
 * bus to its clock.  Each net gets one of KiCad's own tuning patterns (PNS_HEADLESS_SESSION's "tune", as Tune Match
 * Group uses it) on the stretch the caller names, or on its longest straight run inside the box given.
 *
 * What is matched is the delay the timing check measures (the simulated flight time into the receiver for DDR nets,
 * else the delay of the routed path through the stackup), not a length: a meander's millimetre is worth less than a
 * straight one's, so a pass lays the patterns, measures every net again and corrects each pattern's length by what the
 * last one really gained.  Every pass starts from the board as it was given, so nothing is tuned on top of a pattern
 * of an earlier pass.
 */

#include "hand_route.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <generators/pcb_tuning_pattern.h>
#include <netinfo.h>
#include <pcb_track.h>
#include <router/pns_headless_session.h>
#include <tool/tool_manager.h>

#include "board_physics.h"
#include "bus_tune.h"
#include "si_ddr.h"
#include "si_topology.h"

namespace ANALYSIS
{

using json = nlohmann::json;

namespace
{

constexpr double    IU = 1e6;   // nm per mm
constexpr long long UNCONSTRAINED = 1000000LL * 1000000LL;

double r3( double v ) { return std::round( v * 1e3 ) / 1e3; }

/// A number for a sentence: three decimals at most, no trailing zeros.
std::string num( double v )
{
    char buf[40];
    snprintf( buf, sizeof( buf ), "%.3f", v );
    std::string t = buf;

    while( t.find( '.' ) != std::string::npos && ( t.back() == '0' || t.back() == '.' ) )
    {
        const bool dot = t.back() == '.';
        t.pop_back();

        if( dot )
            break;
    }

    return t == "-0" ? "0" : t;
}

std::string bareNet( const std::string& n )
{
    return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n;
}

struct STRETCH
{
    bool   given = false;
    double ax = 0, ay = 0, bx = 0, by = 0;   // mm
    std::string layer;
};

struct MEMBER
{
    std::string asked, net;      ///< net: the board's own name
    STRETCH     stretch;
    double      base = NAN;      ///< its delay with the old patterns of the stretch taken out (what a new pattern adds to)
    double      before = NAN, now = NAN, add = 0, gained = 0, psPerMm = 6.9;
    bool        tuned = false, longer = false;
    int         mate = -1;       ///< the other half of its differential pair, when both are in the group
    bool        lead = true;     ///< the half the pair's one pattern is laid from
    double      skewAdd = 0;     ///< mm a bump of its own adds to this half, to level the pair
    double      skewGained = 0;
    std::string note;
};

/// The board's name of a net given with or without the sheet's leading slash; "" when there is none.
std::string boardNet( const BOARD* aBoard, const std::string& aName )
{
    for( const std::string& n : { aName, "/" + aName } )
    {
        if( NETINFO_ITEM* ni = aBoard->FindNet( wxString::FromUTF8( n ) ) )
        {
            if( ni->GetNetCode() > 0 )
                return std::string( ni->GetNetname().ToUTF8() );
        }
    }

    return std::string();
}

/// The delay of each net in ps: the flight time of the DDR check where it knows the net, else the routed path's.
std::map<std::string, double> measure( const BOARD* aBoard, const std::vector<std::string>& aNets, bool aFlight,
                                       const std::string& aFrom, const std::string& aTo, std::string& aHow )
{
    std::map<std::string, double> out;
    std::unique_ptr<PHYSICS>      phys = ReadBoard( aBoard );

    if( aFlight )
    {
        DDR_OPTIONS o;
        o.simulate = true;

        if( !aFrom.empty() )
            o.controller = aFrom;

        if( !aTo.empty() )
            o.memories = { aTo };

        try
        {
            DDR_RESULT r = DdrTiming( *phys, o );

            for( const DDR_NET& n : r.nets )
            {
                for( const DDR_TO& t : n.to )
                {
                    if( !aTo.empty() && t.memory != aTo )
                        continue;

                    out[bareNet( n.net )] = ( t.flightNs ? *t.flightNs : t.routeNs ) * 1000;
                    break;
                }
            }
        }
        catch( const ANALYSIS_ERROR& )
        {
        }
    }

    bool routed = false;

    for( const std::string& net : aNets )
    {
        if( out.count( bareNet( net ) ) )
            continue;

        try
        {
            TOPOLOGY    t = NetTopology( *phys, net );
            ENDS        e = PickEnds( t, aFrom, aTo.empty() ? std::vector<std::string>{} : std::vector<std::string>{ aTo } );
            const TPIN* drv = &e.driver;
            const TPIN* rx = e.receivers.empty() ? nullptr : &e.receivers.front();

            for( const TPIN& p : t.pins )
            {
                if( !aFrom.empty() && p.ref == aFrom )
                    drv = &p;

                if( !aTo.empty() && p.ref == aTo )
                    rx = &p;
            }

            if( !rx )
                continue;

            auto path = PathBetween( t, drv->node, rx->node );

            if( !path )
                continue;

            out[bareNet( net )] = PathDelay( t, *path ).td * 1e12;
            routed = true;
        }
        catch( const ANALYSIS_ERROR& )
        {
        }
    }

    aHow = aFlight && !routed ? "flight" : aFlight ? "flight (route delay where the timing check does not know the net)" : "route";
    return out;
}

/// The net's straight track to tune: the one the stretch names, else its longest run (inside the box when one is given).
bool pickStretch( const BOARD* aBoard, MEMBER& m, const std::optional<std::array<double, 4>>& aBox, bool aReplace )
{
    if( m.stretch.given )
        return true;

    // The net's straight runs: its plain tracks, and (when old patterns are to be replaced) the base line of each
    // tuning pattern it carries, joined end to end where they lie in one line.  Without that a net tuned once has
    // only the scraps between its meanders left, and could not be tuned again.
    struct RUN
    {
        double       ax, ay, bx, by;
        PCB_LAYER_ID layer;
    };

    std::vector<RUN>                    runs;
    std::set<const PCB_TUNING_PATTERN*> seen;

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() != PCB_TRACE_T || std::string( t->GetNetname().ToUTF8() ) != m.net )
            continue;

        if( const PCB_TUNING_PATTERN* pat = dynamic_cast<PCB_TUNING_PATTERN*>( t->GetParentGroup() ) )
        {
            if( aReplace && seen.insert( pat ).second )
                runs.push_back( { pat->GetPosition().x / IU, pat->GetPosition().y / IU, pat->GetEnd().x / IU, pat->GetEnd().y / IU, t->GetLayer() } );

            continue;
        }

        runs.push_back( { t->GetStart().x / IU, t->GetStart().y / IU, t->GetEnd().x / IU, t->GetEnd().y / IU, t->GetLayer() } );
    }

    for( bool merged = true; merged; )
    {
        merged = false;

        for( size_t i = 0; i < runs.size() && !merged; i++ )
        {
            for( size_t k = i + 1; k < runs.size() && !merged; k++ )
            {
                RUN& p = runs[i];
                RUN& q = runs[k];

                if( p.layer != q.layer )
                    continue;

                for( int flip = 0; flip < 4 && !merged; flip++ )
                {
                    // p's far end, shared point, q's far end
                    const double fx = flip & 1 ? p.bx : p.ax, fy = flip & 1 ? p.by : p.ay, sx = flip & 1 ? p.ax : p.bx, sy = flip & 1 ? p.ay : p.by;
                    const double tx = flip & 2 ? q.bx : q.ax, ty = flip & 2 ? q.by : q.ay, gx = flip & 2 ? q.ax : q.bx, gy = flip & 2 ? q.ay : q.by;

                    if( std::hypot( sx - tx, sy - ty ) > 0.005 )
                        continue;

                    const double l1 = std::hypot( sx - fx, sy - fy ), l2 = std::hypot( gx - tx, gy - ty );

                    if( l1 < 1e-9 || l2 < 1e-9 )
                        continue;

                    const double cross = ( ( sx - fx ) * ( gy - ty ) - ( sy - fy ) * ( gx - tx ) ) / ( l1 * l2 );
                    const double along = ( ( sx - fx ) * ( gx - tx ) + ( sy - fy ) * ( gy - ty ) ) / ( l1 * l2 );

                    if( std::abs( cross ) < 1e-3 && along > 0 )
                    {
                        p = { fx, fy, gx, gy, p.layer };
                        runs.erase( runs.begin() + k );
                        merged = true;
                    }
                }
            }
        }
    }

    double best = 0;

    for( const RUN& run : runs )
    {
        double ax = run.ax, ay = run.ay, bx = run.bx, by = run.by;

        if( aBox )
        {
            // clip the segment to the box (Liang-Barsky)
            double       t0 = 0, t1 = 1;
            const double dx = bx - ax, dy = by - ay;
            const double p[4] = { -dx, dx, -dy, dy };
            const double q[4] = { ax - ( *aBox )[0], ( *aBox )[2] - ax, ay - ( *aBox )[1], ( *aBox )[3] - ay };
            bool         out = false;

            for( int i = 0; i < 4 && !out; i++ )
            {
                if( std::abs( p[i] ) < 1e-12 )
                {
                    out = q[i] < 0;
                    continue;
                }

                const double r = q[i] / p[i];

                if( p[i] < 0 )
                    t0 = std::max( t0, r );
                else
                    t1 = std::min( t1, r );
            }

            if( out || t0 >= t1 )
                continue;

            const double cx = ax + dx * t0, cy = ay + dy * t0;
            bx = ax + dx * t1;
            by = ay + dy * t1;
            ax = cx;
            ay = cy;
        }

        const double len = std::hypot( bx - ax, by - ay );

        if( len > best )
        {
            best = len;
            m.stretch.ax = ax;
            m.stretch.ay = ay;
            m.stretch.bx = bx;
            m.stretch.by = by;
            m.stretch.layer = std::string( aBoard->GetLayerName( run.layer ).ToUTF8() );
        }
    }

    return best >= 1.0;
}

PCB_TRACK* trackAt( BOARD* aBoard, const MEMBER& m, double x, double y )
{
    PCB_TRACK* best = nullptr;
    double     bestD = 0.5 * IU;
    VECTOR2I   p( KiROUND( x * IU ), KiROUND( y * IU ) );

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() != PCB_TRACE_T || std::string( t->GetNetname().ToUTF8() ) != m.net )
            continue;

        if( !m.stretch.layer.empty() && std::string( aBoard->GetLayerName( t->GetLayer() ).ToUTF8() ) != m.stretch.layer
            && std::string( BOARD::GetStandardLayerName( t->GetLayer() ).ToUTF8() ) != m.stretch.layer )
        {
            continue;
        }

        const double d = SEG( t->GetStart(), t->GetEnd() ).Distance( p );

        if( d < bestD )
        {
            bestD = d;
            best = t;
        }
    }

    return best;
}

/**
 * One pattern on the member's stretch that adds m.add mm, laid on aBoard.  aSide +1 / -1 / 0 (both tried).  The
 * pattern's wire changes are added to aChanges.  Returns the length gained (mm), < 0 when the tuner could not start.
 */
double layPattern( BOARD* aBoard, PNS_HEADLESS_SESSION& aSession, MEMBER& m, int aSide, const json& aMeander, bool aReplace,
                   json& aChanges, bool aPair )
{
    const STRETCH& s = m.stretch;
    const double   len = std::hypot( s.bx - s.ax, s.by - s.ay );

    if( len < 1.0 )
    {
        m.note = "its stretch is shorter than 1 mm";
        return -1;
    }

    const double ux = ( s.bx - s.ax ) / len, uy = ( s.by - s.ay ) / len;
    const double inset = std::min( 0.5, len * 0.05 );
    const double Ax = s.ax + ux * inset, Ay = s.ay + uy * inset, Bx = s.bx - ux * inset, By = s.by - uy * inset;

    PCB_TRACK* track = trackAt( aBoard, m, Ax, Ay );

    if( !track )
    {
        m.note = "there is no track of the net at the start of its stretch";
        return -1;
    }

    if( dynamic_cast<PCB_TUNING_PATTERN*>( track->GetParentGroup() ) && !aReplace )
    {
        m.note = "the stretch already carries a tuning pattern (replace: true lays it afresh)";
        return -1;
    }

    const double maxAmp = aMeander.contains( "maxAmplitude" )
                                  ? aMeander["maxAmplitude"].get<double>() / IU
                                  : PCB_TUNING_PATTERN::DefaultSettings( aBoard->GetDesignSettings(), aPair ? LENGTH_TUNING_MODE::DIFF_PAIR : LENGTH_TUNING_MODE::SINGLE ).m_maxAmplitude / IU;

    auto nm = []( double v ) { return (long long) std::llround( v * IU ); };
    auto run = [&]( const std::string& aStep, json aExtra ) -> json
    {
        json c = { { "op", "tune" }, { "mode", aPair ? "diffpair" : "single" }, { "step", aStep } };

        for( auto& [k, v] : aExtra.items() )
            c[k] = v;

        return aSession.Run( c );
    };

    json base = aMeander;
    base["overrideCustomRules"] = true;
    base["isTimeDomain"] = false;
    base["targetSignalLength"] = { { "min", 0 }, { "opt", UNCONSTRAINED }, { "max", UNCONSTRAINED } };

    struct RESULT
    {
        double gain = -1;
        bool   tuned = false;
        int    side = 0;
    };

    auto attempt = [&]( int side, bool commit ) -> RESULT
    {
        RESULT r;
        r.side = side;

        // first a target the line can only be too long for: the placer then reports the line as it is
        json probe = base;
        probe["targetLength"] = { { "min", 0 }, { "opt", 0 }, { "max", 1 } };

        // (looked up afresh: an earlier attempt that took an old pattern out also took its tracks)
        PCB_TRACK* now = trackAt( aBoard, m, Ax, Ay );

        if( !now )
        {
            m.note = "there is no track of the net at the start of its stretch";
            return r;
        }

        json started = run( "start", { { "id", now->m_Uuid.AsStdString() }, { "x", nm( Ax ) }, { "y", nm( Ay ) }, { "ex", nm( Bx ) }, { "ey", nm( By ) },
                                       { "meander", probe }, { "replace", aReplace } } );

        if( !started.value( "ok", false ) || started.value( "state", std::string() ) != "tune" )
        {
            run( "cancel", json::object() );
            m.note = started.value( "error", std::string( "the tuner did not start on the stretch" ) );
            return r;
        }

        // a pattern taken out to tune the stretch afresh stays out, whatever becomes of this attempt
        if( started.contains( "changes" ) )
        {
            for( const json& c : started["changes"] )
                aChanges.push_back( c );
        }

        const double nx = -uy * side, ny = ux * side;
        json         moved = run( "move", { { "x", nm( Bx + nx * maxAmp ) }, { "y", nm( By + ny * maxAmp ) } } );

        if( !moved.contains( "length" ) )
        {
            run( "cancel", json::object() );
            m.note = "the tuner could not measure the net";
            return r;
        }

        const double before = moved["length"].get<double>() / IU;
        const double goal = before + m.add;
        json         meander = base;
        meander["targetLength"] = { { "min", nm( goal - 0.03 ) }, { "opt", nm( goal ) }, { "max", nm( goal + 0.03 ) } };

        json res = run( "settings", { { "meander", meander } } );

        if( !res.value( "hasMeanders", false ) )
        {
            run( "cancel", json::object() );
            r.gain = 0;
            return r;
        }

        r.gain = res.value( "length", 0.0 ) / IU - before;
        r.tuned = res.value( "status", std::string() ) == "tuned";

        if( commit )
        {
            json fixed = run( "fix", json::object() );

            if( fixed.contains( "changes" ) )
            {
                for( const json& c : fixed["changes"] )
                    aChanges.push_back( c );
            }

            if( !fixed.value( "ok", false ) )
                r.gain = 0;
        }
        else
        {
            run( "cancel", json::object() );
        }

        return r;
    };

    std::vector<int> sides = aSide ? std::vector<int>{ aSide } : std::vector<int>{ 1, -1 };
    RESULT           best;

    if( sides.size() > 1 )
    {
        for( int side : sides )
        {
            RESULT r = attempt( side, false );

            if( ( r.tuned && !best.tuned ) || ( r.tuned == best.tuned && r.gain > best.gain ) )
                best = r;
        }

        if( best.gain <= 0 )
        {
            if( m.note.empty() )
                m.note = "no meander fits on either side of the stretch";

            return best.gain < 0 ? -1 : 0;
        }
    }
    else
    {
        best.side = sides[0];
    }

    RESULT done = attempt( best.side, true );
    m.tuned = done.tuned;

    if( done.gain > 0 )
        m.note.clear();

    if( done.gain > 0 && !done.tuned && done.gain >= m.add )
        m.note = "the pattern could not be trimmed nearer than " + num( done.gain - m.add ) + " mm over what was asked";
    else if( done.gain > 0 && !done.tuned )
        m.note = "the stretch has room for only " + num( done.gain ) + " mm of the " + num( m.add ) + " mm asked: widen the lanes here, or give it a longer stretch";

    return done.gain;
}

} // namespace


json TuneFlightJson( const BOARD* aBoard, const json& aRequest )
{
    if( !aRequest.contains( "nets" ) || !aRequest["nets"].is_array() || aRequest["nets"].empty() )
        return { { "error", "tune_flight: nets lists the nets to bring to one flight time." } };

    std::vector<MEMBER> members;

    for( const json& j : aRequest["nets"] )
    {
        MEMBER m;
        m.asked = j.is_string() ? j.get<std::string>() : j.dump();
        m.net = boardNet( aBoard, m.asked );

        if( m.net.empty() )
            return { { "error", "tune_flight: there is no net " + m.asked + " on the board." } };

        members.push_back( m );
    }

    std::vector<std::string> matchNets;

    if( aRequest.contains( "match" ) && !aRequest["match"].is_null() )
    {
        const json& mj = aRequest["match"];

        for( const json& j : mj.is_array() ? mj : json::array( { mj } ) )
        {
            const std::string n = j.is_string() ? boardNet( aBoard, j.get<std::string>() ) : std::string();

            if( n.empty() )
                return { { "error", "tune_flight: match names the net (or the pair) the others are tuned to; " + j.dump() + " is not on the board." } };

            matchNets.push_back( n );
        }
    }

    std::optional<std::array<double, 4>> box;

    if( aRequest.contains( "area" ) && aRequest["area"].is_array() && aRequest["area"].size() == 4 )
    {
        const json& a = aRequest["area"];
        box = std::array<double, 4>{ std::min( a[0].get<double>(), a[2].get<double>() ), std::min( a[1].get<double>(), a[3].get<double>() ),
                                     std::max( a[0].get<double>(), a[2].get<double>() ), std::max( a[1].get<double>(), a[3].get<double>() ) };
    }

    if( aRequest.contains( "stretches" ) && aRequest["stretches"].is_object() )
    {
        for( MEMBER& m : members )
        {
            for( const std::string& k : { m.asked, bareNet( m.net ), m.net } )
            {
                if( !aRequest["stretches"].contains( k ) )
                    continue;

                const json& s = aRequest["stretches"][k];

                if( s.contains( "at" ) && s.contains( "to" ) && s["at"].is_array() && s["to"].is_array() && s["at"].size() >= 2 && s["to"].size() >= 2 )
                {
                    m.stretch.given = true;
                    m.stretch.ax = s["at"][0].get<double>();
                    m.stretch.ay = s["at"][1].get<double>();
                    m.stretch.bx = s["to"][0].get<double>();
                    m.stretch.by = s["to"][1].get<double>();
                    m.stretch.layer = s.value( "layer", std::string() );
                }

                break;
            }
        }
    }

    const double      tol = aRequest.value( "tolerance_ps", 2.0 );
    const double      pairTol = aRequest.value( "pair_tolerance_ps", 1.0 );
    const int         passes = std::max( 1, std::min( 10, aRequest.value( "passes", 6 ) ) );
    const bool        flight = aRequest.value( "measure", std::string( "flight" ) ) != "route";
    const bool        replace = aRequest.value( "replace", true );
    const std::string from = aRequest.value( "from", std::string() ), to = aRequest.value( "to", std::string() );
    const std::string sideName = aRequest.value( "side", std::string( "auto" ) );
    const int         side = sideName == "left" ? -1 : sideName == "right" ? 1 : 0;
    json              meander = json::object();

    if( aRequest.contains( "amplitude" ) && aRequest["amplitude"].is_number() )
        meander["maxAmplitude"] = (long long) std::llround( aRequest["amplitude"].get<double>() * IU );

    if( aRequest.contains( "spacing" ) && aRequest["spacing"].is_number() )
        meander["spacing"] = (long long) std::llround( aRequest["spacing"].get<double>() * IU );

    if( aRequest.contains( "corner" ) && aRequest["corner"].is_string() )
        meander["cornerStyle"] = aRequest["corner"];

    if( aRequest.contains( "single_sided" ) && aRequest["single_sided"].is_boolean() )
        meander["singleSided"] = aRequest["single_sided"];

    // ---- where everything stands
    std::vector<std::string> all;

    for( const MEMBER& m : members )
        all.push_back( m.net );

    for( const std::string& n : matchNets )
        all.push_back( n );

    std::string                   how;
    std::map<std::string, double> d0 = measure( aBoard, all, flight, from, to, how );

    for( MEMBER& m : members )
    {
        auto it = d0.find( bareNet( m.net ) );

        if( it == d0.end() )
            return { { "error", "tune_flight: " + m.asked + " is not routed from its driver to its receiver yet (give from and to when the parts are not found)." } };

        m.before = m.now = m.base = it->second;
    }

    for( MEMBER& m : members )
        pickStretch( aBoard, m, box, replace );

    // Tuned before?  Then the old patterns go first, and what a net needs is counted from what it is without them.
    if( replace )
    {
        bool any = false;

        for( const PCB_GENERATOR* gen : aBoard->Generators() )
            any = any || dynamic_cast<const PCB_TUNING_PATTERN*>( gen );

        if( any )
        {
            auto copy = CopyBoard( aBoard );

            if( copy )
            {
                bool stripped = false;

                {
                    TOOL_MANAGER toolMgr;
                    toolMgr.SetEnvironment( copy.get(), nullptr, nullptr, nullptr, nullptr );
                    PNS_HEADLESS_SESSION session( copy.get(), &toolMgr );

                    for( MEMBER& m : members )
                    {
                        const STRETCH& st = m.stretch;
                        const double   len = std::hypot( st.bx - st.ax, st.by - st.ay );

                        if( len < 1.0 )
                            continue;

                        const double inset = std::min( 0.5, len * 0.05 );
                        const double ax = st.ax + ( st.bx - st.ax ) / len * inset, ay = st.ay + ( st.by - st.ay ) / len * inset;
                        const double bx = st.bx - ( st.bx - st.ax ) / len * inset, by = st.by - ( st.by - st.ay ) / len * inset;
                        PCB_TRACK*   t = trackAt( copy.get(), m, ax, ay );

                        if( !t )
                            continue;

                        auto iu = []( double v ) { return (long long) std::llround( v * IU ); };
                        json started = session.Run( { { "op", "tune" }, { "mode", "single" }, { "step", "start" }, { "id", t->m_Uuid.AsStdString() },
                                                      { "x", iu( ax ) }, { "y", iu( ay ) }, { "ex", iu( bx ) }, { "ey", iu( by ) }, { "replace", true } } );

                        stripped = stripped || started.value( "replaced", false );
                        session.Run( { { "op", "tune" }, { "mode", "single" }, { "step", "cancel" } } );
                    }
                }

                if( stripped )
                {
                    std::string                   h;
                    std::map<std::string, double> d = measure( copy.get(), all, flight, from, to, h );

                    for( MEMBER& m : members )
                    {
                        auto it = d.find( bareNet( m.net ) );

                        if( it != d.end() )
                            m.base = it->second;
                    }
                }
            }
        }
    }

    // the two halves of a differential pair are tuned as one: one coupled pattern, to the mean of the two
    for( size_t i = 0; i < members.size(); i++ )
    {
        if( members[i].mate >= 0 )
            continue;

        const std::string nm = bareNet( members[i].net );

        for( const auto& [x, y] : std::vector<std::pair<std::string, std::string>>{ { "_P", "_N" }, { "_p", "_n" }, { "+", "-" }, { "P", "N" } } )
        {
            if( nm.size() <= x.size() || nm.compare( nm.size() - x.size(), x.size(), x ) != 0 )
                continue;

            const std::string other = nm.substr( 0, nm.size() - x.size() ) + y;

            for( size_t k = 0; k < members.size(); k++ )
            {
                if( k != i && members[k].mate < 0 && bareNet( members[k].net ) == other )
                {
                    members[i].mate = (int) k;
                    members[k].mate = (int) i;
                    members[k].lead = false;
                }
            }

            break;
        }
    }

    auto ctl0 = [&]( const MEMBER& m ) { return m.mate >= 0 ? ( m.base + members[m.mate].base ) / 2 : m.base; };
    auto ctl = [&]( const MEMBER& m ) { return m.mate >= 0 ? ( m.now + members[m.mate].now ) / 2 : m.now; };

    double target = 0;
    std::string targetFrom;

    if( aRequest.contains( "target_ps" ) && aRequest["target_ps"].is_number() )
    {
        target = aRequest["target_ps"].get<double>();
        targetFrom = "target_ps";
    }
    else if( !matchNets.empty() )
    {
        double sum = 0;
        int    k = 0;

        for( const std::string& n : matchNets )
        {
            auto it = d0.find( bareNet( n ) );

            if( it == d0.end() )
                return { { "error", "tune_flight: " + bareNet( n ) + " (match) is not routed yet." } };

            sum += it->second;
            k++;
        }

        target = sum / k;
        targetFrom = "match";
    }
    else
    {
        for( const MEMBER& m : members )
            target = std::max( target, m.base );

        targetFrom = "the longest net";
    }

    for( MEMBER& m : members )
    {
        if( !pickStretch( aBoard, m, box, replace ) )
            m.note = box ? "no straight run of at least 1 mm inside the area" : "no straight run of at least 1 mm";

        m.longer = ctl0( m ) > target + tol;

        if( m.longer )
            m.note = "already " + num( ctl0( m ) - target ) + " ps longer than the target: meanders cannot shorten it";
    }

    auto needs = [&]( const MEMBER& m ) { return m.lead && !m.longer && std::isfinite( m.before ) && target - ctl0( m ) > tol; };

    // the first guess: the stretch's own delay per millimetre is not known yet, so a typical inner layer's
    for( MEMBER& m : members )
        m.add = needs( m ) ? ( target - ctl0( m ) ) / m.psPerMm : 0;

    for( MEMBER& m : members )
    {
        if( m.mate >= 0 && std::isfinite( m.base ) && std::isfinite( members[m.mate].base )
            && members[m.mate].base - m.base > pairTol )
        {
            m.skewAdd = ( members[m.mate].base - m.base ) / 6.9;
        }
    }

    json changes = json::array();
    int  pass = 0, patterns = 0;

    // the pass that came nearest is the one answered: a later one is not always the better one
    struct BEST
    {
        double              score = std::numeric_limits<double>::infinity();
        json                changes;
        std::vector<MEMBER> members;
        int                 patterns = 0;
    } best;

    for( pass = 1; pass <= passes; pass++ )
    {
        auto copy = CopyBoard( aBoard );

        if( !copy )
            return { { "error", "tune_flight: the board could not be copied for tuning." } };

        changes = json::array();
        patterns = 0;

        {
            TOOL_MANAGER toolMgr;
            toolMgr.SetEnvironment( copy.get(), nullptr, nullptr, nullptr, nullptr );
            PNS_HEADLESS_SESSION session( copy.get(), &toolMgr );

            // the bumps that level a pair first: they are laid on plain track, before the coupled pattern beside them
            for( MEMBER& m : members )
            {
                m.skewGained = 0;

                if( m.mate < 0 || ( m.stretch.ax == m.stretch.bx && m.stretch.ay == m.stretch.by ) )
                    continue;

                const STRETCH whole = m.stretch;

                if( m.skewAdd >= 0.02 )
                {
                    MEMBER bump = m;
                    bump.add = m.skewAdd;
                    bump.stretch.bx = whole.ax + ( whole.bx - whole.ax ) * 0.3;
                    bump.stretch.by = whole.ay + ( whole.by - whole.ay ) * 0.3;

                    const double g = layPattern( copy.get(), session, bump, 0, meander, replace, changes, false );

                    if( g > 0 )
                    {
                        m.skewGained = g;
                        patterns++;

                        if( m.note.rfind( "pair skew: ", 0 ) == 0 )
                            m.note.clear();
                    }
                    else if( !bump.note.empty() )
                    {
                        m.note = "pair skew: " + ( bump.note.rfind( "pair skew: ", 0 ) == 0 ? bump.note.substr( 11 ) : bump.note );
                    }
                }
            }

            for( MEMBER& m : members )
            {
                m.gained = 0;
                m.tuned = false;

                if( m.stretch.ax == m.stretch.bx && m.stretch.ay == m.stretch.by )
                    continue;

                // a pair: the shorter half first gets a small bump of its own on the first part of the stretch (that
                // levels the two), the coupled pattern takes the rest
                STRETCH whole = m.stretch;

                if( m.mate >= 0 )
                {
                    if( !m.lead )
                        continue;

                    if( m.skewAdd >= 0.02 || members[m.mate].skewAdd >= 0.02 )
                    {
                        m.stretch.ax = whole.ax + ( whole.bx - whole.ax ) * 0.36;
                        m.stretch.ay = whole.ay + ( whole.by - whole.ay ) * 0.36;
                    }
                }

                if( m.add < 0.02 )
                {
                    m.stretch = whole;
                    continue;
                }

                const double g = layPattern( copy.get(), session, m, side, meander, replace, changes, m.mate >= 0 );
                m.stretch = whole;

                if( g > 0 )
                {
                    m.gained = g;
                    patterns++;
                }
            }
        }

        std::string                   h2;
        std::map<std::string, double> d = measure( copy.get(), all, flight, from, to, h2 );
        bool                          done = true;

        for( MEMBER& m : members )
        {
            auto it = d.find( bareNet( m.net ) );

            if( it != d.end() )
                m.now = it->second;
        }

        {
            double score = 0;

            for( const MEMBER& m : members )
            {
                if( !std::isfinite( m.now ) )
                    continue;

                const double e = std::max( 0.0, std::abs( ctl( m ) - target ) - tol );
                const double sk = m.mate >= 0 && std::isfinite( members[m.mate].now ) ? std::max( 0.0, std::abs( m.now - members[m.mate].now ) - pairTol ) : 0;
                score += e * e + sk * sk;
            }

            if( score < best.score - 1e-9 )
            {
                best.score = score;
                best.changes = changes;
                best.members = members;
                best.patterns = patterns;
            }
        }

        for( MEMBER& m : members )
        {
            // the two halves of a pair against each other: the shorter one's bump grows by what is still missing
            if( m.mate >= 0 && m.lead && std::isfinite( m.now ) && std::isfinite( members[m.mate].now ) )
            {
                MEMBER&      o = members[m.mate];
                const double diff = m.now - o.now;   // > 0: the mate is the shorter

                if( std::abs( diff ) > pairTol && pass < passes )
                {
                    double signedAdd = ( o.skewAdd - m.skewAdd ) + diff / 6.9;   // > 0: on the mate

                    o.skewAdd = signedAdd > 0 ? signedAdd : 0;
                    m.skewAdd = signedAdd < 0 ? -signedAdd : 0;
                    done = false;
                }
            }

            if( !needs( m ) )
                continue;

            const double err = target - ctl( m );

            if( std::abs( err ) <= tol )
                continue;

            // what a millimetre of this pattern was really worth; the next pass asks for the corrected length
            if( m.gained > 0.05 && std::abs( ctl( m ) - ctl0( m ) ) > 0.5 )
            {
                m.psPerMm = ( ctl( m ) - ctl0( m ) ) / m.gained;
                const double next = ( target - ctl0( m ) ) / m.psPerMm;

                if( std::abs( next - m.add ) > 0.01 && ( m.tuned || next < m.add ) )
                {
                    m.add = next;
                    done = false;
                }
            }
        }

        if( done )
            break;
    }

    if( !best.members.empty() )
    {
        // (the notes and the asked lengths of the last pass go with its members; the best pass has its own)
        members = best.members;
        changes = best.changes;
        patterns = best.patterns;
    }

    // One change for each item: what the whole run did to it.  A pair is laid in two steps (the bump that levels it,
    // then the coupled pattern), and the second takes out track the first one made: an item both added and removed
    // here never reaches the board, and what was on the board and is removed goes before anything is added.
    {
        std::vector<std::string>           order;
        std::map<std::string, std::string> first;
        std::map<std::string, json>        last;

        for( const json& c : changes )
        {
            const std::string id = c.value( "id", std::string() );

            if( id.empty() )
                continue;

            if( !first.count( id ) )
            {
                first[id] = c.value( "kind", std::string() );
                order.push_back( id );
            }

            last[id] = c;
        }

        json removed = json::array(), kept = json::array();

        for( const std::string& id : order )
        {
            json              c = last[id];
            const bool        isNew = first[id] == "ADDED";
            const std::string kind = c.value( "kind", std::string() );

            if( kind == "REMOVED" )
            {
                if( !isNew )
                    removed.push_back( c );

                continue;
            }

            c["kind"] = isNew ? "ADDED" : "MODIFIED";
            kept.push_back( c );
        }

        for( const json& c : changes )
        {
            if( c.value( "id", std::string() ).empty() )
                kept.push_back( c );
        }

        changes = removed;

        for( const json& c : kept )
            changes.push_back( c );
    }

    json rows = json::array();
    bool ok = true;

    double longest = 0;

    for( const MEMBER& m : members )
        longest = std::max( longest, ctl0( m ) );

    for( const MEMBER& m : members )
    {
        const double err = m.now - target;
        const bool   good = std::abs( ctl( m ) - target ) <= tol && ( m.mate < 0 || std::abs( m.now - members[m.mate].now ) <= std::max( pairTol, 1.0 ) + 1e-9 );
        ok = ok && good;

        const MEMBER& lead = m.lead || m.mate < 0 ? m : members[m.mate];
        json          j = { { "net", bareNet( m.net ) }, { "before_ps", r3( m.before ) }, { "after_ps", r3( m.now ) }, { "error_ps", r3( err ) },
                            { "added_mm", r3( lead.gained ) }, { "ok", good } };

        if( m.mate >= 0 )
        {
            j["pair_with"] = bareNet( members[m.mate].net );
            j["pair_skew_ps"] = r3( m.now - members[m.mate].now );

            if( m.skewGained > 0 )
                j["skew_bump_mm"] = r3( m.skewGained );
        }

        if( lead.gained > 0 || m.stretch.given )
        {
            j["stretch"] = { { "at", { r3( m.stretch.ax ), r3( m.stretch.ay ) } }, { "to", { r3( m.stretch.bx ), r3( m.stretch.by ) } },
                             { "layer", m.stretch.layer } };
        }

        if( !m.note.empty() && !good )
            j["note"] = m.note;
        else if( !lead.note.empty() && !good )
            j["note"] = lead.note;

        rows.push_back( j );
    }

    json res = { { "ok", ok }, { "target_ps", r3( target ) }, { "target_from", targetFrom }, { "tolerance_ps", tol }, { "measured", how },
                 { "passes", std::min( pass, passes ) }, { "patterns", patterns }, { "nets", rows }, { "changes", changes } };

    if( longest > target + tol )
    {
        res["longest_ps"] = r3( longest );
        res["advice"] = "Some nets are already longer than the target, and a pattern can only add. Tune the whole group, the nets it is matched to included, to the longest: put them in nets and give target_ps " + num( std::ceil( longest ) ) + ".";
    }

    return res;
}

} // namespace ANALYSIS
