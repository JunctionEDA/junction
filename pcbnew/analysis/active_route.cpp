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

#include "active_route.h"
#include "sketch_route.h"
#include "autoroute/ar_model.h"
#include "autoroute/ar_router.h"

#include <algorithm>
#include <chrono>
#include <array>
#include <cmath>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <tuple>
#include <vector>

#include <board.h>
#include <connectivity/connectivity_algo.h>
#include <connectivity/connectivity_data.h>
#include <footprint.h>
#include <lset.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_track.h>
#include <ratsnest/ratsnest_data.h>
#include <zone.h>

namespace ANALYSIS
{

using json = nlohmann::json;

namespace
{

using Pt = std::array<double, 2>;

double dist( const Pt& a, const Pt& b )
{
    return std::sqrt( ( a[0] - b[0] ) * ( a[0] - b[0] ) + ( a[1] - b[1] ) * ( a[1] - b[1] ) );
}

double nm( double v )
{
    return std::round( v * 1e6 ) / 1e6;
}

json pt( const Pt& p )
{
    return json::array( { nm( p[0] ), nm( p[1] ) } );
}

std::string bare( const std::string& n )
{
    return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n;
}

bool ptOf( const json& j, Pt& out )
{
    if( !j.is_array() || j.size() < 2 || !j[0].is_number() || !j[1].is_number() )
        return false;

    out = { j[0].get<double>(), j[1].get<double>() };
    return true;
}

std::vector<Pt> ptsOf( const json& j )
{
    std::vector<Pt> out;

    if( j.is_array() )
    {
        for( const json& q : j )
        {
            Pt p;

            if( ptOf( q, p ) )
                out.push_back( p );
        }
    }

    return out;
}

/// Whether the segments ab and cd cross or touch.
bool segsCross( const Pt& a, const Pt& b, const Pt& c, const Pt& d )
{
    auto side = []( const Pt& p, const Pt& q, const Pt& r )
    {
        return ( q[0] - p[0] ) * ( r[1] - p[1] ) - ( q[1] - p[1] ) * ( r[0] - p[0] );
    };

    const double d1 = side( c, d, a ), d2 = side( c, d, b ), d3 = side( a, b, c ), d4 = side( a, b, d );

    return ( ( d1 > 0 && d2 < 0 ) || ( d1 < 0 && d2 > 0 ) ) && ( ( d3 > 0 && d4 < 0 ) || ( d3 < 0 && d4 > 0 ) );
}

/// One unrouted connection: a line of the ratsnest.
struct CONN
{
    std::string              net;
    Pt                       a{}, b{};
    std::string              aRef, aPad, bRef, bPad;
    std::vector<std::string> aLayers, bLayers;
    bool                     poured = false;
};

struct END_OF
{
    std::string              ref, pad;
    std::vector<std::string> layers;
};

END_OF endOf( const BOARD_CONNECTED_ITEM* aItem )
{
    END_OF e;

    if( !aItem )
        return e;

    LSET on = aItem->GetLayerSet() & LSET::AllCuMask();

    if( const BOARD* board = aItem->GetBoard() )
        on &= board->GetEnabledLayers();

    for( PCB_LAYER_ID layer : LSET( on ).CuStack() )
        e.layers.push_back( std::string( LSET::Name( layer ).ToUTF8() ) );

    if( aItem->Type() == PCB_PAD_T )
    {
        const PAD* pad = static_cast<const PAD*>( aItem );
        e.pad = std::string( pad->GetNumber().ToUTF8() );

        if( const FOOTPRINT* fp = pad->GetParentFootprint() )
            e.ref = std::string( fp->GetReference().ToUTF8() );
    }

    return e;
}

/// The board's open connections, in an order that does not depend on the run.
std::vector<CONN> openConnections( const BOARD* aBoard )
{
    std::vector<CONN>                  out;
    std::shared_ptr<CONNECTIVITY_DATA> conn = aBoard->GetConnectivity();

    if( !conn )
        return out;

    std::set<int> poured;

    for( const ZONE* z : aBoard->Zones() )
    {
        if( !z->GetIsRuleArea() && z->GetNetCode() > 0 )
            poured.insert( z->GetNetCode() );
    }

    for( const NETINFO_ITEM* net : aBoard->GetNetInfo() )
    {
        const int code = net->GetNetCode();

        if( code <= 0 )
            continue;

        RN_NET* rn = conn->GetRatsnestForNet( code );

        if( !rn )
            continue;

        for( const CN_EDGE& e : rn->GetEdges() )
        {
            if( !e.GetSourceNode() || !e.GetTargetNode() )
                continue;

            const VECTOR2I s = e.GetSourcePos(), t = e.GetTargetPos();
            CONN           c;
            c.net = std::string( net->GetNetname().ToUTF8() );
            c.a = { s.x / 1e6, s.y / 1e6 };
            c.b = { t.x / 1e6, t.y / 1e6 };

            if( dist( c.a, c.b ) < 1e-6 )
                continue;

            END_OF ea = endOf( e.GetSourceNode()->Parent() ), eb = endOf( e.GetTargetNode()->Parent() );

            // one way round every time: the end that sorts first is the start
            if( std::tie( c.b[0], c.b[1] ) < std::tie( c.a[0], c.a[1] ) )
            {
                std::swap( c.a, c.b );
                std::swap( ea, eb );
            }

            c.aRef = ea.ref;
            c.aPad = ea.pad;
            c.aLayers = ea.layers;
            c.bRef = eb.ref;
            c.bPad = eb.pad;
            c.bLayers = eb.layers;
            c.poured = poured.count( code ) > 0;
            out.push_back( std::move( c ) );
        }
    }

    std::stable_sort( out.begin(), out.end(), []( const CONN& x, const CONN& y )
    {
        return std::tie( x.net, x.a[0], x.a[1], x.b[0], x.b[1] ) < std::tie( y.net, y.a[0], y.a[1], y.b[0], y.b[1] );
    } );

    return out;
}

bool has( const std::vector<std::string>& v, const std::string& s )
{
    return std::find( v.begin(), v.end(), s ) != v.end();
}

json connJson( const CONN& c )
{
    return { { "net", c.net },        { "from", pt( c.a ) },      { "to", pt( c.b ) },
             { "from_ref", c.aRef },  { "from_pad", c.aPad },     { "to_ref", c.bRef },
             { "to_pad", c.bPad },    { "length", nm( dist( c.a, c.b ) ) },
             { "from_layers", c.aLayers }, { "to_layers", c.bLayers } };
}

/// Connections that leave together and arrive together.
struct GROUP
{
    std::vector<CONN>        conns;    ///< every one turned the same way: a at the group's start
    std::vector<std::string> layers;   ///< the layers still to try, best first
};

} // namespace


json ActiveRouteJson( const BOARD* aBoard, const json& aRequest )
{
    if( !aBoard )
        return { { "error", "No board is open." } };

    std::vector<CONN> all = openConnections( aBoard );

    // ---- the copper layers
    std::vector<std::string> copper;

    for( PCB_LAYER_ID layer : LSET( aBoard->GetEnabledLayers() & LSET::AllCuMask() ).CuStack() )
        copper.push_back( std::string( LSET::Name( layer ).ToUTF8() ) );

    // ---- what was picked
    auto strings = [&]( const char* key ) -> std::vector<std::string>
    {
        std::vector<std::string> v;

        if( aRequest.contains( key ) && aRequest[key].is_array() )
        {
            for( const json& s : aRequest[key] )
            {
                if( s.is_string() )
                    v.push_back( s.get<std::string>() );
            }
        }

        return v;
    };

    const std::vector<std::string> nets = strings( "nets" ), refs = strings( "refs" );
    const std::vector<Pt>          at = ptsOf( aRequest.value( "at", json::array() ) );
    const std::vector<Pt>          cross = ptsOf( aRequest.value( "cross", json::array() ) );
    std::vector<std::pair<std::string, std::string>> pads;

    if( aRequest.contains( "pads" ) && aRequest["pads"].is_array() )
    {
        for( const json& p : aRequest["pads"] )
        {
            if( p.is_array() && p.size() >= 2 && p[0].is_string() && p[1].is_string() )
                pads.emplace_back( p[0].get<std::string>(), p[1].get<std::string>() );
        }
    }

    struct PICK
    {
        std::string net;
        Pt          a{}, b{};
    };

    std::vector<PICK> exact;

    if( aRequest.contains( "connections" ) && aRequest["connections"].is_array() )
    {
        for( const json& c : aRequest["connections"] )
        {
            PICK p;

            if( c.is_object() && c.contains( "from" ) && c.contains( "to" ) && ptOf( c["from"], p.a ) && ptOf( c["to"], p.b ) )
            {
                p.net = c.value( "net", std::string() );
                exact.push_back( p );
            }
        }
    }

    const bool narrowed = !nets.empty() || !refs.empty() || !at.empty() || cross.size() >= 2 || !pads.empty() || !exact.empty();
    json       failed = json::array();
    json       notes = json::array();

    for( const std::string& n : nets )
    {
        bool known = false;

        for( const NETINFO_ITEM* net : aBoard->GetNetInfo() )
            known = known || bare( std::string( net->GetNetname().ToUTF8() ) ) == bare( n );

        if( !known )
            failed.push_back( { { "net", n }, { "reason", "The board has no net of this name." } } );
    }

    for( const std::string& r : refs )
    {
        if( !aBoard->FindFootprintByReference( wxString::FromUTF8( r ) ) )
            failed.push_back( { { "net", "" }, { "ref", r }, { "reason", "The board has no footprint " + r + "." } } );
    }

    std::vector<CONN> picked;

    if( !narrowed )
    {
        for( const CONN& c : all )
        {
            if( !c.poured )
                picked.push_back( c );
        }
    }
    else
    {
        // connections between two of the named footprints, when there are any, are what naming them means
        bool between = false;

        if( refs.size() >= 2 )
        {
            for( const CONN& c : all )
                between = between || ( !c.poured && c.aRef != c.bRef && has( refs, c.aRef ) && has( refs, c.bRef ) );
        }

        auto near_ = []( const Pt& p, const Pt& q ) { return dist( p, q ) < 0.02; };

        for( const CONN& c : all )
        {
            bool take = false;

            for( const std::string& n : nets )
                take = take || bare( n ) == bare( c.net );

            if( !c.poured && !refs.empty() )
                take = take || ( between ? ( c.aRef != c.bRef && has( refs, c.aRef ) && has( refs, c.bRef ) )
                                         : ( has( refs, c.aRef ) || has( refs, c.bRef ) ) );

            for( const auto& [ref, pad] : pads )
                take = take || ( c.aRef == ref && c.aPad == pad ) || ( c.bRef == ref && c.bPad == pad );

            for( const Pt& p : at )
                take = take || near_( p, c.a ) || near_( p, c.b );

            for( size_t i = 1; i < cross.size(); i++ )
                take = take || segsCross( cross[i - 1], cross[i], c.a, c.b );

            for( const PICK& p : exact )
            {
                take = take || ( ( p.net.empty() || bare( p.net ) == bare( c.net ) )
                                 && ( ( near_( p.a, c.a ) && near_( p.b, c.b ) ) || ( near_( p.a, c.b ) && near_( p.b, c.a ) ) ) );
            }

            if( take )
                picked.push_back( c );
        }
    }

    std::vector<std::string> allowed;

    for( const std::string& l : strings( "layers" ) )
    {
        if( has( copper, l ) && !has( allowed, l ) )
            allowed.push_back( l );
    }

    if( allowed.empty() )
        allowed = copper;

    if( aRequest.value( "info", false ) )
    {
        json list = json::array();

        for( const CONN& c : picked )
            list.push_back( connJson( c ) );

        return { { "connections", list }, { "layers", copper }, { "failed", failed } };
    }

    json out = { { "items", json::array() }, { "total", (int) picked.size() }, { "routed", 0 }, { "groups", json::array() } };

    if( picked.empty() )
    {
        out["failed"] = failed;
        out["notes"] = notes;
        out["error"] = narrowed ? "Nothing of what was picked has a connection left to route."
                                : "Every connection of the board is already routed.";
        return out;
    }

    // ---- the groups
    const std::vector<Pt> guide = ptsOf( aRequest.value( "guide", json::array() ) );
    const bool            guided = guide.size() >= 2;
    std::vector<GROUP>    groups;

    {
        std::vector<bool> used( picked.size(), false );

        if( guided )
        {
            // every connection follows the guide, its end nearer the guide's start first
            for( CONN& c : picked )
            {
                if( dist( c.a, guide.front() ) + dist( c.b, guide.back() ) > dist( c.b, guide.front() ) + dist( c.a, guide.back() ) )
                {
                    std::swap( c.a, c.b );
                    std::swap( c.aRef, c.bRef );
                    std::swap( c.aPad, c.bPad );
                    std::swap( c.aLayers, c.bLayers );
                }
            }
        }

        for( size_t seed = 0; seed < picked.size(); seed++ )
        {
            if( used[seed] )
                continue;

            GROUP                 g;
            std::set<std::string> netsIn;
            used[seed] = true;
            g.conns.push_back( picked[seed] );
            netsIn.insert( picked[seed].net );

            for( bool grew = true; grew; )
            {
                grew = false;

                for( size_t j = 0; j < picked.size(); j++ )
                {
                    if( used[j] || netsIn.count( picked[j].net ) )
                        continue;

                    CONN c = picked[j];
                    bool join = guided;

                    for( size_t k = 0; k < g.conns.size() && !join; k++ )
                    {
                        const CONN& m = g.conns[k];

                        // pads of the same two footprints may sit a few pins apart; strangers have to be neighbours
                        auto reach = [&]( const std::string& r1, const std::string& r2 )
                        {
                            return !r1.empty() && r1 == r2 ? 6.0 : 3.0;
                        };

                        if( dist( c.a, m.a ) <= reach( c.aRef, m.aRef ) && dist( c.b, m.b ) <= reach( c.bRef, m.bRef ) )
                        {
                            join = true;
                        }
                        else if( dist( c.b, m.a ) <= reach( c.bRef, m.aRef ) && dist( c.a, m.b ) <= reach( c.aRef, m.bRef ) )
                        {
                            std::swap( c.a, c.b );
                            std::swap( c.aRef, c.bRef );
                            std::swap( c.aPad, c.bPad );
                            std::swap( c.aLayers, c.bLayers );
                            join = true;
                        }
                    }

                    if( join )
                    {
                        used[j] = true;
                        netsIn.insert( c.net );
                        g.conns.push_back( std::move( c ) );
                        grew = true;
                    }
                }
            }

            groups.push_back( std::move( g ) );
        }
    }

    // the layers of a group: the allowed ones, those most of its pads are on first (the order asked for breaks ties)
    for( GROUP& g : groups )
    {
        std::vector<std::pair<int, std::string>> votes;

        for( const std::string& l : allowed )
        {
            int v = 0;

            for( const CONN& c : g.conns )
                v += ( has( c.aLayers, l ) ? 1 : 0 ) + ( has( c.bLayers, l ) ? 1 : 0 );

            votes.emplace_back( v, l );
        }

        std::stable_sort( votes.begin(), votes.end(), []( const auto& x, const auto& y ) { return x.first > y.first; } );

        for( const auto& [v, l] : votes )
            g.layers.push_back( l );
    }

    // the big groups first (they need the room), then the short ones
    std::stable_sort( groups.begin(), groups.end(), []( const GROUP& x, const GROUP& y )
    {
        if( x.conns.size() != y.conns.size() )
            return x.conns.size() > y.conns.size();

        auto span = []( const GROUP& g )
        {
            double s = 0;

            for( const CONN& c : g.conns )
                s += dist( c.a, c.b );

            return s / g.conns.size();
        };

        return span( x ) < span( y );
    } );

    // ---- route group after group
    const bool   vias = aRequest.value( "vias", false );
    const double timeMs = std::clamp( aRequest.value( "time_ms", 30000.0 ), 1000.0, 600000.0 );
    const double share = std::max( 1000.0, timeMs / std::max<size_t>( 1, groups.size() ) );

    std::vector<std::unique_ptr<PCB_TRACK>> laid;
    std::vector<const PCB_TRACK*>           base;
    json&                                   items = out["items"];
    int                                     routed = 0, conn = 0;
    std::set<std::string>                   noteSeen;

    auto keep = [&]( const json& aItems )
    {
        int top = -1;

        for( json it : aItems )
        {
            NETINFO_ITEM* net = aBoard->FindNet( wxString::FromUTF8( it.value( "netName", std::string() ) ) );
            top = std::max( top, it.value( "conn", 0 ) );
            it["conn"] = conn + it.value( "conn", 0 );

            if( it.value( "kind", std::string() ) == "via" )
            {
                auto         via = std::make_unique<PCB_VIA>( const_cast<BOARD*>( aBoard ) );
                PCB_LAYER_ID topL = F_Cu, bottomL = B_Cu;

                if( it.contains( "span" ) && it["span"].is_array() && it["span"].size() == 2 )
                {
                    const int a = aBoard->GetLayerID( wxString::FromUTF8( it["span"][0].get<std::string>() ) ),
                              b = aBoard->GetLayerID( wxString::FromUTF8( it["span"][1].get<std::string>() ) );

                    if( a >= 0 && b >= 0 )
                    {
                        topL = ToLAYER_ID( a );
                        bottomL = ToLAYER_ID( b );
                    }
                }

                via->SetPosition( VECTOR2I( KiROUND( it.value( "x", 0.0 ) * 1e6 ), KiROUND( it.value( "y", 0.0 ) * 1e6 ) ) );
                via->SetViaType( topL == F_Cu && bottomL == B_Cu ? VIATYPE::THROUGH : VIATYPE::BLIND );
                via->SetLayerPair( topL, bottomL );
                via->SetWidth( PADSTACK::ALL_LAYERS, KiROUND( it.value( "size", 0.5 ) * 1e6 ) );
                via->SetDrill( KiROUND( it.value( "drill", 0.2 ) * 1e6 ) );

                if( net )
                    via->SetNet( net );

                base.push_back( via.get() );
                laid.push_back( std::move( via ) );
            }
            else
            {
                const int layer = aBoard->GetLayerID( wxString::FromUTF8( it.value( "layer", std::string() ) ) );

                if( layer < 0 )
                    continue;

                auto t = std::make_unique<PCB_TRACK>( const_cast<BOARD*>( aBoard ) );
                t->SetStart( VECTOR2I( KiROUND( it.value( "x1", 0.0 ) * 1e6 ), KiROUND( it.value( "y1", 0.0 ) * 1e6 ) ) );
                t->SetEnd( VECTOR2I( KiROUND( it.value( "x2", 0.0 ) * 1e6 ), KiROUND( it.value( "y2", 0.0 ) * 1e6 ) ) );
                t->SetWidth( KiROUND( it.value( "width", 0.2 ) * 1e6 ) );
                t->SetLayer( ToLAYER_ID( layer ) );

                if( net )
                    t->SetNet( net );

                base.push_back( t.get() );
                laid.push_back( std::move( t ) );
            }

            items.push_back( std::move( it ) );
        }

        conn += top + 1;
    };

    std::vector<CONN> leftover;
    const auto        began = std::chrono::steady_clock::now();

    // (a group that leaves some of itself open on one layer comes back as a smaller group for the next)
    for( size_t gi = 0; gi < groups.size(); gi++ )
    {
        GROUP g = groups[gi];

        if( g.layers.empty() )
        {
            leftover.insert( leftover.end(), g.conns.begin(), g.conns.end() );
            continue;
        }

        const std::string layer = g.layers.front();
        g.layers.erase( g.layers.begin() );

        Pt A{ 0, 0 }, B{ 0, 0 };

        for( const CONN& c : g.conns )
        {
            A = { A[0] + c.a[0] / g.conns.size(), A[1] + c.a[1] / g.conns.size() };
            B = { B[0] + c.b[0] / g.conns.size(), B[1] + c.b[1] / g.conns.size() };
        }

        json request = { { "kind", "sketch_route" }, { "layer", layer }, { "mode", "auto" }, { "vias", vias },
                         { "time_ms", share },       { "retry_open", false },
                         { "stitch", false } };
        json path = json::array();

        if( guided )
        {
            for( const Pt& p : guide )
                path.push_back( pt( p ) );
        }
        else
        {
            // From the middle of the starts to the middle of the far ends the way a track would be drawn by hand:
            // straight away from the pads, one run at 45 degrees, straight onto the far pads (a line at any other
            // angle would have the group follow it in steps).  Pads in a column are left sideways, pads in a row
            // upwards or downwards: the group runs square to the line its pads lie on.
            double halfS = 0, halfE = 0;   // half of what the pads span at either end

            auto axisOf = [&]( bool aFar ) -> char
            {
                if( g.conns.size() < 2 )
                    return 0;

                double x0 = 1e18, x1 = -1e18, y0 = 1e18, y1 = -1e18;

                for( const CONN& c : g.conns )
                {
                    const Pt& p = aFar ? c.b : c.a;
                    x0 = std::min( x0, p[0] );
                    x1 = std::max( x1, p[0] );
                    y0 = std::min( y0, p[1] );
                    y1 = std::max( y1, p[1] );
                }

                ( aFar ? halfE : halfS ) = std::max( x1 - x0, y1 - y0 ) / 2;

                if( x1 - x0 > 1.5 * ( y1 - y0 ) + 0.1 )
                    return 'V';

                if( y1 - y0 > 1.5 * ( x1 - x0 ) + 0.1 )
                    return 'H';

                return 0;
            };

            const double dx = B[0] - A[0], dy = B[1] - A[1], ax = std::abs( dx ), ay = std::abs( dy );
            const double sx = dx >= 0 ? 1.0 : -1.0, sy = dy >= 0 ? 1.0 : -1.0;

            const char longAxis = ax >= ay ? 'H' : 'V';
            char       sAxis = axisOf( false ), eAxis = axisOf( true );

            // a pad joins its track with one 45 degree jog: the straight run at an end is as long as its pads are wide
            const double stubS = halfS + 1.0, stubE = halfE + 1.0;

            // the two corners of the way for a start along aS and an arrival along aE; none when it does not fit
            auto corners = [&]( char aS, char aE ) -> std::vector<Pt>
            {
                if( std::min( ax, ay ) < 0.5 )
                    return {};

                if( aS == aE )
                {
                    const double longer = aS == 'H' ? ax : ay, shorter = aS == 'H' ? ay : ax;

                    if( longer - shorter < 1.0 )
                        return {};

                    // the straight runs share what is left: each as long as its pads need to fan out, if it fits
                    const double spare = longer - shorter;
                    const double r = spare >= stubS + stubE ? stubS + ( spare - stubS - stubE ) / 2
                                                            : spare * stubS / ( stubS + stubE );
                    const Pt     P1 = aS == 'H' ? Pt{ A[0] + sx * r, A[1] } : Pt{ A[0], A[1] + sy * r };
                    return { P1, Pt{ P1[0] + sx * shorter, P1[1] + sy * shorter } };
                }

                const double d = aS == 'H' ? std::min( ax - stubS, ay - stubE ) : std::min( ay - stubS, ax - stubE );

                if( d < 0.5 )
                    return {};

                const Pt P1 = aS == 'H' ? Pt{ A[0] + sx * ( ax - d ), A[1] } : Pt{ A[0], A[1] + sy * ( ay - d ) };
                return { P1, Pt{ P1[0] + sx * d, P1[1] + sy * d } };
            };


            if( !sAxis && !eAxis )
                sAxis = eAxis = longAxis;
            else if( !sAxis )
                sAxis = longAxis;
            else if( !eAxis )
                eAxis = longAxis;

            std::vector<Pt> mid = corners( sAxis, eAxis );

            if( mid.empty() )
                mid = corners( sAxis, sAxis == 'H' ? 'V' : 'H' );

            if( mid.empty() )
                mid = corners( longAxis, longAxis );

            path.push_back( pt( A ) );

            for( const Pt& p : mid )
                path.push_back( pt( p ) );

            path.push_back( pt( B ) );
        }

        request["path"] = path;
        request["nets"] = json::array();
        request["ends"] = json::object();

        for( const CONN& c : g.conns )
        {
            request["nets"].push_back( c.net );
            request["ends"][c.net] = json::array( { pt( c.a ), pt( c.b ) } );
        }

        // without vias what is left of a group stays on its layer; with them the router may use every allowed layer
        request["layers"] = vias ? json( allowed ) : json::array( { layer } );

        for( const char* k : { "gap", "width" } )
        {
            if( aRequest.contains( k ) && aRequest[k].is_number() )
                request[k] = aRequest[k];
        }

        const json res = SketchRouteWith( aBoard, request, base );

        std::set<std::string> open;
        std::map<std::string, std::string> why;

        for( const json& f : res.value( "failed", json::array() ) )
        {
            open.insert( f.value( "net", std::string() ) );
            why[f.value( "net", std::string() )] = f.value( "reason", std::string() );
        }

        // only what was finished is kept: a track that stops half way is of no use to a tool that routes at once
        json good = json::array();

        std::set<std::string> mine;

        for( const CONN& c : g.conns )
            mine.insert( c.net );

        // (and only tracks of the connections that were picked: nothing is added to a net nobody asked for)
        for( const json& it : res.value( "items", json::array() ) )
        {
            const std::string net = it.value( "netName", std::string() );

            if( mine.count( net ) && !open.count( net ) )
                good.push_back( it );
        }

        int done = 0;

        for( const CONN& c : g.conns )
            done += open.count( c.net ) ? 0 : 1;

        // a sketch planner answer without items (nothing fitted at all) leaves the whole group open
        if( good.empty() )
            done = 0;

        if( done > 0 )
        {
            keep( good );
            routed += done;

            json bus = res.value( "bus", json::object() );
            json grp = { { "layer", layer },
                         { "nets", bus.value( "nets", json::array() ) },
                         { "width", bus.value( "width", 0.0 ) },
                         { "gap", bus.value( "gap", 0.0 ) },
                         { "centre", bus.value( "centre", json::array() ) },
                         { "total", (int) g.conns.size() },
                         { "routed", done } };
            out["groups"].push_back( std::move( grp ) );

            for( const json& n : res.value( "notes", json::array() ) )
            {
                if( n.is_string() && noteSeen.insert( n.get<std::string>() ).second )
                    notes.push_back( n );
            }
        }

        if( done < (int) g.conns.size() )
        {
            GROUP rest;
            rest.layers = g.layers;

            for( const CONN& c : g.conns )
            {
                if( done == 0 || open.count( c.net ) )
                    rest.conns.push_back( c );
            }

            groups.push_back( std::move( rest ) );
        }
    }

    // ---- what no group could take on any layer goes to the autorouter as single connections, everything laid so
    // far on the board: its last word decides what is reported open
    if( !leftover.empty() )
    {
        auto islandOf = []( const AR::MNet* aNet, const Pt& aAt ) -> int
        {
            for( size_t c = 0; aNet && c < aNet->clusters.size(); c++ )
            {
                for( const AR::MCond* cd : aNet->clusters[c]->items )
                {
                    for( const Pt& p : cd->anchors )
                    {
                        if( dist( p, aAt ) < 2e-3 )
                            return (int) c;
                    }
                }
            }

            return -1;
        };

        std::unique_ptr<AR::MDoc>              with = AR::ReadModel( aBoard, base );
        std::vector<std::string>               names;
        std::map<std::string, std::vector<Pt>> endsOf;

        for( const CONN& c : leftover )
        {
            if( !endsOf.count( c.net ) )
                names.push_back( c.net );

            endsOf[c.net].push_back( c.a );
            endsOf[c.net].push_back( c.b );
        }

        // only the connections that were picked: the other islands of a net stay as they are
        for( const std::string& name : names )
        {
            AR::MNet* net = with->netlist.nets.get( name );

            if( !net || net->clusters.size() <= 2 )
                continue;

            std::set<int> hit;

            for( const Pt& p : endsOf[name] )
                hit.insert( islandOf( net, p ) );

            hit.erase( -1 );

            if( hit.size() >= 2 )
            {
                std::vector<const AR::MCluster*> mine;

                for( const int c : hit )
                    mine.push_back( net->clusters[c] );

                net->clusters = mine;
            }
        }

        const double spent = std::chrono::duration<double, std::milli>( std::chrono::steady_clock::now() - began ).count();
        nlohmann::ordered_json o = { { "nets", names },      { "passes", 2 },         { "timeMs", std::max( 3000.0, timeMs - spent ) },
                                     { "allowVias", vias },  { "matchLengths", false }, { "stitch", false },
                                     { "retryOpen", false }, { "layers", allowed } };

        const AR::RouteResult rr = AR::Route( *with, AR::OptionsFromJson( o ) );
        const json            rj = AR::ResultToJson( rr );
        std::set<std::string> lost, asked( names.begin(), names.end() );

        for( const AR::Failed& f : rr.failed )
            lost.insert( f.net );

        json got = json::array();

        for( const json& it : rj.value( "items", json::array() ) )
        {
            const std::string net = it.value( "netName", std::string() );

            if( asked.count( net ) && !lost.count( net ) )
                got.push_back( it );
        }

        if( !got.empty() )
            keep( got );

        std::unique_ptr<AR::MDoc> now = AR::ReadModel( aBoard, base );
        int                       single = 0;

        for( const CONN& c : leftover )
        {
            const AR::MNet* net = now->netlist.nets.get( c.net );
            const int       ia = islandOf( net, c.a ), ib = islandOf( net, c.b );

            if( net && ( net->clusters.size() < 2 || ( ia >= 0 && ia == ib ) ) )
            {
                routed++;
                single++;
            }
            else
            {
                failed.push_back( { { "net", c.net }, { "from", pt( c.a ) }, { "to", pt( c.b ) },
                                    { "reason", vias ? "No way was found within the design rules."
                                                     : "No way was found on the allowed layers without a via." } } );
            }
        }

        if( single > 0 )
            out["single"] = single;
    }

    // ---- two connections of one net, made one after the other, may cross: where they do, the tracks are cut so
    // that they meet end to end there (a junction, as it would be drawn by hand)
    for( bool again = true; again; )
    {
        again = false;

        for( size_t i = 0; i < items.size() && !again; i++ )
        {
            if( items[i].value( "kind", std::string() ) == "via" )
                continue;

            for( size_t j = i + 1; j < items.size() && !again; j++ )
            {
                if( items[j].value( "kind", std::string() ) == "via"
                    || items[j].value( "netName", std::string() ) != items[i].value( "netName", std::string() )
                    || items[j].value( "layer", std::string() ) != items[i].value( "layer", std::string() ) )
                {
                    continue;
                }

                const Pt p{ items[i].value( "x1", 0.0 ), items[i].value( "y1", 0.0 ) },
                        p2{ items[i].value( "x2", 0.0 ), items[i].value( "y2", 0.0 ) },
                        q{ items[j].value( "x1", 0.0 ), items[j].value( "y1", 0.0 ) },
                        q2{ items[j].value( "x2", 0.0 ), items[j].value( "y2", 0.0 ) };
                const Pt r{ p2[0] - p[0], p2[1] - p[1] }, e{ q2[0] - q[0], q2[1] - q[1] };
                const double den = r[0] * e[1] - r[1] * e[0];

                if( std::abs( den ) < 1e-12 )
                    continue;

                const double t = ( ( q[0] - p[0] ) * e[1] - ( q[1] - p[1] ) * e[0] ) / den;
                const double u = ( ( q[0] - p[0] ) * r[1] - ( q[1] - p[1] ) * r[0] ) / den;
                const double lr = std::hypot( r[0], r[1] ), le = std::hypot( e[0], e[1] );

                // (well inside both: a track that ends on another is a tee already)
                if( t * lr < 2e-3 || ( 1 - t ) * lr < 2e-3 || u * le < 2e-3 || ( 1 - u ) * le < 2e-3 )
                    continue;

                const double x = std::round( ( p[0] + t * r[0] ) * 1e6 ) / 1e6, y = std::round( ( p[1] + t * r[1] ) * 1e6 ) / 1e6;
                json         a2 = items[i], b2 = items[j];

                items[i]["x2"] = x;
                items[i]["y2"] = y;
                a2["x1"] = x;
                a2["y1"] = y;
                items[j]["x2"] = x;
                items[j]["y2"] = y;
                b2["x1"] = x;
                b2["y1"] = y;
                items.push_back( std::move( a2 ) );
                items.push_back( std::move( b2 ) );
                again = true;
            }
        }
    }

    int segs = 0, viaCount = 0;

    for( const json& it : items )
        ( it.value( "kind", std::string() ) == "via" ? viaCount : segs )++;

    out["routed"] = routed;
    out["failed"] = failed;
    out["segments"] = segs;
    out["vias"] = viaCount;
    out["notes"] = notes;
    return out;
}

} // namespace ANALYSIS
