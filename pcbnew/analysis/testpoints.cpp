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

#include "testpoints.h"
#include "board_physics.h"
#include "autoplace.h"   // EdgeOutlineRing

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <regex>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <convert_shape_list_to_polygon.h>
#include <footprint.h>
#include <lset.h>
#include <pad.h>
#include <pcb_shape.h>
#include <pcb_track.h>
#include <string_utils.h>

namespace ANALYSIS
{

namespace
{

double mmOf( int v )
{
    return v / 1e6;
}


std::string num( double v )
{
    return Num( v, 6 );
}


double segDist( const PT& a, const PT& b, const PT& p )
{
    double dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    double t = l2 ? std::max( 0.0, std::min( 1.0, ( ( p.x - a.x ) * dx + ( p.y - a.y ) * dy ) / l2 ) ) : 0;
    return std::hypot( a.x + t * dx - p.x, a.y + t * dy - p.y );
}


bool pointInPoly( const RING& P, double x, double y )
{
    bool in = false;

    for( size_t i = 0, j = P.size() - 1; i < P.size(); j = i++ )
    {
        const PT& a = P[i];
        const PT& b = P[j];

        if( ( ( a.y > y ) != ( b.y > y ) ) && x < ( b.x - a.x ) * ( y - a.y ) / ( b.y - a.y ) + a.x )
            in = !in;
    }

    return in;
}


/// The distance from a point to a closed ring's edges.
double ringDist( const RING& r, const PT& p )
{
    double d = std::numeric_limits<double>::infinity();

    for( size_t i = 0; i < r.size(); i++ )
        d = std::min( d, segDist( r[i], r[( i + 1 ) % r.size()], p ) );

    return d;
}


RING ringOf( const SHAPE_LINE_CHAIN& c )
{
    RING r;

    for( int k = 0; k < c.PointCount(); k++ )
        r.push_back( { mmOf( c.CPoint( k ).x ), mmOf( c.CPoint( k ).y ) } );

    return r;
}


double ringArea( const RING& r )
{
    double a = 0;

    for( size_t i = 0; i < r.size(); i++ )
        a += r[i].x * r[( i + 1 ) % r.size()].y - r[( i + 1 ) % r.size()].x * r[i].y;

    return a / 2;
}


struct YARD
{
    const FOOTPRINT* fp;
    std::string      side;
    RING             poly;
};


/// Every footprint's courtyard as drawn (pcb-tools courtyards(): its lines chained 0.02 mm apart), per side.
std::vector<YARD> courtyards( const BOARD* aBoard )
{
    std::vector<YARD> out;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        for( PCB_LAYER_ID layer : { F_CrtYd, B_CrtYd } )
        {
            // the web's own chaining (circles as 32 points), not KiCad's arc approximation: the distances to a
            // round courtyard then agree to the micron
            for( const auto& loop : CourtyardLoops( fp, layer ) )
            {
                RING r;

                for( const auto& p : loop )
                    r.push_back( { p[0], p[1] } );

                out.push_back( { fp, layer == F_CrtYd ? "top" : "bottom", r } );
            }
        }
    }

    return out;
}


/// The board outline (pcb-tools boardOutline): the Edge.Cuts loop with the largest area, empty when the board
/// draws no Edge.Cuts at all (KiCad would make one from the items' bounding box).
RING boardOutline( const BOARD* aBoard )
{
    std::vector<std::array<double, 2>> ring;
    RING                               r;

    EdgeOutlineRing( aBoard, ring );

    for( const auto& p : ring )
        r.push_back( { p[0], p[1] } );

    return r;
}


std::string refOf( const FOOTPRINT* fp )
{
    return fp ? fp->GetReference().ToStdString() : "?";
}


const int RANK_TESTPAD = 0, RANK_THT = 1, RANK_VIA = 2, RANK_SMD = 3;

int rankOf( const std::string& k )
{
    return k == "testpad" ? RANK_TESTPAD : k == "tht" ? RANK_THT : k == "via" ? RANK_VIA : RANK_SMD;
}


bool has( const std::vector<std::string>& v, const std::string& s )
{
    return std::find( v.begin(), v.end(), s ) != v.end();
}


std::vector<std::string> wanted( const TESTPOINT_RULES& R )
{
    if( R.side == "both" )
        return { "top", "bottom" };

    return { R.side };
}


struct NET_POINTS
{
    int                      pads = 0;
    std::vector<PROBE_POINT> points;
};


/// Every point of every net a probe could land on, with what is wrong with each under the rules (probePoints).
std::vector<std::pair<std::string, NET_POINTS>> probePoints( const BOARD* aBoard, const TESTPOINT_RULES& R )
{
    const BOARD_DESIGN_SETTINGS& bds = aBoard->GetDesignSettings();
    RING                         outline = boardOutline( aBoard );
    std::vector<YARD>            yards = courtyards( aBoard );
    LSET                         copper = aBoard->GetEnabledLayers() & LSET::AllCuMask();
    std::vector<std::string>     want = wanted( R );

    std::vector<std::pair<std::string, NET_POINTS>> nets;
    std::map<std::string, size_t>                   at;

    auto netAt = [&]( const std::string& n ) -> NET_POINTS&
    {
        auto it = at.find( n );

        if( it == at.end() )
        {
            at[n] = nets.size();
            nets.push_back( { n, NET_POINTS() } );
            return nets.back().second;
        }

        return nets[it->second].second;
    };

    auto judge = [&]( PROBE_POINT& p, const FOOTPRINT* owner )
    {
        if( p.size + 1e-6 < R.minSize )
            p.problems.push_back( num( R3( p.size ) ) + " mm is smaller than the " + num( R.minSize )
                                  + " mm a probe needs" );

        bool reach = false;

        for( const std::string& s : p.sides )
            reach |= has( want, s );

        if( !reach )
            p.problems.push_back( std::string( "not reachable from the " ) + ( R.side == "top" ? "top" : "bottom" ) );

        if( !outline.empty() )
        {
            double d = ringDist( outline, { p.x, p.y } );

            if( d < R.edgeClearance )
                p.problems.push_back( num( R3( d ) ) + " mm from the board edge (" + num( R.edgeClearance )
                                      + " mm)" );
        }

        if( p.kind != "smd" )
        {
            for( const YARD& y : yards )
            {
                if( y.fp == owner || !has( p.sides, y.side ) )
                    continue;

                if( pointInPoly( y.poly, p.x, p.y ) )
                {
                    p.problems.push_back( "under " + refOf( y.fp ) );
                    break;
                }

                double d = ringDist( y.poly, { p.x, p.y } );

                if( d - p.size / 2 < R.partClearance )
                {
                    p.problems.push_back( num( R3( std::max( 0.0, d - p.size / 2 ) ) ) + " mm from "
                                          + refOf( y.fp ) + " (" + num( R.partClearance ) + " mm)" );
                    break;
                }
            }
        }
    };

    // the board's items in the file's order: footprints, then tracks and vias
    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::string ref = refOf( fp );
        bool        test = IsTestFootprint( fp );
        int         index = -1;

        for( PAD* pad : fp->Pads() )
        {
            index++;
            std::string net = pad->GetNetname().ToStdString();

            if( net.empty() || net.rfind( "unconnected-", 0 ) == 0 )
                continue;

            LSET layers = pad->GetLayerSet() & copper;

            if( layers.none() )
                continue;

            netAt( net ).pads++;
            bool tht = pad->GetAttribute() == PAD_ATTRIB::PTH;
            bool front = layers.test( F_Cu ), back = layers.test( B_Cu );

            if( !front && !back )
                continue;

            PROBE_POINT pp;
            bool        testpad = test || pad->GetProperty() == PAD_PROP::TESTPOINT;
            VECTOR2I    sz = pad->GetSize( PADSTACK::ALL_LAYERS );

            pp.kind = testpad ? "testpad" : tht ? "tht" : "smd";
            pp.id = fp->m_Uuid.AsStdString();
            pp.ref = ref;
            pp.pad = pad->GetNumber().ToStdString();
            pp.index = index;
            pp.x = R3( mmOf( pad->GetPosition().x ) );
            pp.y = R3( mmOf( pad->GetPosition().y ) );
            pp.size = R3( mmOf( std::min( sz.x, sz.y ) ) );
            pp.assigned = testpad;
            pp.item = pad;

            if( front )
                pp.sides.push_back( "top" );

            if( back )
                pp.sides.push_back( "bottom" );

            judge( pp, fp );

            if( pp.kind == "smd" && !R.componentPads )
                pp.problems.push_back( "a part's own pad (allow part pads to probe it)" );

            netAt( net ).points.push_back( pp );
        }
    }

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() != PCB_VIA_T )
            continue;

        PCB_VIA*    via = static_cast<PCB_VIA*>( t );
        std::string net = via->GetNetname().ToStdString();

        if( net.empty() )
            continue;

        PROBE_POINT pp;
        pp.kind = "via";
        pp.id = via->m_Uuid.AsStdString();
        pp.x = R3( mmOf( via->GetPosition().x ) );
        pp.y = R3( mmOf( via->GetPosition().y ) );
        pp.size = R3( mmOf( via->GetWidth( F_Cu ) ) );
        pp.item = via;

        if( via->TopLayer() == F_Cu || via->BottomLayer() == F_Cu )
            pp.sides.push_back( "top" );

        if( via->TopLayer() == B_Cu || via->BottomLayer() == B_Cu )
            pp.sides.push_back( "bottom" );

        if( pp.sides.empty() )
            continue;

        bool openF = has( pp.sides, "top" )
                     && !via->Padstack().IsTented( F_Cu ).value_or( bds.m_TentViasFront );
        bool openB = has( pp.sides, "bottom" )
                     && !via->Padstack().IsTented( B_Cu ).value_or( bds.m_TentViasBack );

        pp.assigned = ( openF && has( want, "top" ) ) || ( openB && has( want, "bottom" ) );
        judge( pp, nullptr );
        netAt( net ).points.push_back( pp );
    }

    return nets;
}

} // namespace


bool BoardOutlineBox( const BOARD* aBoard, std::array<double, 4>& aBox )
{
    RING r = boardOutline( aBoard );

    if( r.empty() )
        return false;

    aBox = { std::numeric_limits<double>::infinity(), std::numeric_limits<double>::infinity(),
             -std::numeric_limits<double>::infinity(), -std::numeric_limits<double>::infinity() };

    for( const PT& p : r )
    {
        aBox[0] = std::min( aBox[0], p.x );
        aBox[1] = std::min( aBox[1], p.y );
        aBox[2] = std::max( aBox[2], p.x );
        aBox[3] = std::max( aBox[3], p.y );
    }

    return true;
}


bool IsTestFootprint( const FOOTPRINT* fp )
{
    static const std::regex lib( "(^|:)TestPoint", std::regex::icase );
    static const std::regex ref( "^TP\\d", std::regex::icase );

    return std::regex_search( std::string( fp->GetFPID().Format().c_str() ), lib )
           || std::regex_search( refOf( fp ), ref );
}


std::string TestpointLabel( const PROBE_POINT& p )
{
    if( p.kind == "via" )
        return "via at " + num( p.x ) + ", " + num( p.y );

    return p.ref + " pad " + p.pad;
}


TESTPOINT_RULES TestpointRules( const nlohmann::json& a )
{
    TESTPOINT_RULES R;

    if( !a.is_object() )
        return R;

    auto n = [&]( const char* k, double d )
    {
        return a.contains( k ) && a[k].is_number() ? a[k].get<double>() : d;
    };

    std::string side = a.value( "side", R.side );

    if( side == "top" || side == "bottom" || side == "both" )
        R.side = side;

    R.minSize = n( "minSize", R.minSize );
    R.minPitch = n( "minPitch", R.minPitch );
    R.edgeClearance = n( "edgeClearance", R.edgeClearance );
    R.partClearance = n( "partClearance", R.partClearance );
    R.componentPads = a.contains( "componentPads" ) && a["componentPads"].is_boolean() ? a["componentPads"].get<bool>()
                                                                                         : R.componentPads;
    R.skipSinglePad = a.contains( "skipSinglePad" ) && a["skipSinglePad"].is_boolean() ? a["skipSinglePad"].get<bool>()
                                                                                         : R.skipSinglePad;
    return R;
}


TESTPOINT_REPORT TestpointReport( const BOARD* aBoard, const TESTPOINT_RULES& R )
{
    TESTPOINT_REPORT rep;
    rep.rules = R;

    auto all = probePoints( aBoard, R );

    std::vector<const PROBE_POINT*> assigned;

    for( const auto& [net, e] : all )
    {
        for( const PROBE_POINT& p : e.points )
        {
            if( p.assigned )
                assigned.push_back( &p );
        }
    }

    for( const auto& [net, e] : all )
    {
        if( R.skipSinglePad && e.pads < 2 )
            continue;

        NET_TESTPOINTS nt;
        nt.net = net;
        nt.pads = e.pads;

        for( const PROBE_POINT& p : e.points )
        {
            if( p.assigned )
                nt.points.push_back( p );
        }

        for( PROBE_POINT& p : nt.points )
        {
            for( const PROBE_POINT* q : assigned )
            {
                if( q->id == p.id && q->index == p.index )
                    continue;

                double d = std::hypot( p.x - q->x, p.y - q->y );
                bool   share = false;

                for( const std::string& s : q->sides )
                    share |= has( p.sides, s );

                if( d > 1e-6 && d < R.minPitch && share )
                {
                    p.problems.push_back( num( R3( d ) ) + " mm from another test point (pitch " + num( R.minPitch )
                                          + " mm)" );
                    break;
                }
            }
        }

        for( const PROBE_POINT& p : e.points )
        {
            if( !p.assigned && p.problems.empty() )
                nt.candidates.push_back( p );
        }

        std::stable_sort( nt.candidates.begin(), nt.candidates.end(),
                          []( const PROBE_POINT& a, const PROBE_POINT& b )
                          {
                              if( rankOf( a.kind ) != rankOf( b.kind ) )
                                  return rankOf( a.kind ) < rankOf( b.kind );

                              return a.size > b.size;
                          } );

        bool good = std::any_of( nt.points.begin(), nt.points.end(),
                                 []( const PROBE_POINT& p ) { return p.problems.empty(); } );

        nt.status = good ? "covered" : !nt.candidates.empty() ? "missing" : "unreachable";

        for( const PROBE_POINT& p : nt.points )
        {
            for( const std::string& t : p.problems )
                nt.problems.push_back( TestpointLabel( p ) + ": " + t );
        }

        rep.nets.push_back( nt );
    }

    auto order = []( const std::string& s )
    {
        return s == "unreachable" ? 0 : s == "missing" ? 1 : 2;
    };

    std::stable_sort( rep.nets.begin(), rep.nets.end(),
                      [&]( const NET_TESTPOINTS& a, const NET_TESTPOINTS& b )
                      {
                          if( order( a.status ) != order( b.status ) )
                              return order( a.status ) < order( b.status );

                          return StrNumCmp( wxString::FromUTF8( a.net ), wxString::FromUTF8( b.net ), CMP_T::IGNORE_CASE ) < 0;
                      } );

    for( const NET_TESTPOINTS& nt : rep.nets )
    {
        rep.covered += nt.status == "covered";
        rep.missing += nt.status == "missing";
        rep.unreachable += nt.status == "unreachable";
    }

    rep.total = (int) rep.nets.size();
    return rep;
}


TESTPOINT_ASSIGNMENT AssignTestpoints( const BOARD* aBoard, const TESTPOINT_RULES& aRules,
                                       const std::vector<std::string>& aNets )
{
    TESTPOINT_REPORT        rep = TestpointReport( aBoard, aRules );
    const TESTPOINT_RULES&  R = rep.rules;
    TESTPOINT_ASSIGNMENT    out;
    std::set<std::string>   want;

    auto bare = []( const std::string& n )
    {
        return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n;
    };

    for( const std::string& n : aNets )
        want.insert( bare( n ) );

    std::vector<PROBE_POINT> taken;

    for( const NET_TESTPOINTS& nt : rep.nets )
        taken.insert( taken.end(), nt.points.begin(), nt.points.end() );

    std::vector<const NET_TESTPOINTS*> todo;

    for( const NET_TESTPOINTS& nt : rep.nets )
    {
        if( nt.status != "covered" && ( want.empty() || want.count( bare( nt.net ) ) ) )
            todo.push_back( &nt );
    }

    std::stable_sort( todo.begin(), todo.end(),
                      []( const NET_TESTPOINTS* a, const NET_TESTPOINTS* b )
                      { return a->candidates.size() < b->candidates.size(); } );

    auto probeSide = [&]( const PROBE_POINT& p ) -> std::string
    {
        return R.side == "both" ? p.sides[0] : R.side;
    };

    std::vector<std::pair<std::string, NET_POINTS>> all;
    bool                                            haveAll = false;

    for( const NET_TESTPOINTS* nt : todo )
    {
        const PROBE_POINT* c = nullptr;

        for( const PROBE_POINT& p : nt->candidates )
        {
            bool fits = std::all_of( taken.begin(), taken.end(),
                                     [&]( const PROBE_POINT& q )
                                     {
                                         return std::hypot( p.x - q.x, p.y - q.y ) >= R.minPitch - 1e-6
                                                || !has( q.sides, probeSide( p ) );
                                     } );

            if( fits )
            {
                c = &p;
                break;
            }
        }

        if( !c )
        {
            std::string reason;

            if( !nt->candidates.empty() )
            {
                reason = "every candidate is closer than " + num( R.minPitch ) + " mm to another test point";
            }
            else
            {
                if( !haveAll )
                {
                    all = probePoints( aBoard, R );
                    haveAll = true;
                }

                std::vector<PROBE_POINT> pts = nt->points;

                for( const auto& [net, e] : all )
                {
                    if( net == nt->net )
                        pts.insert( pts.end(), e.points.begin(), e.points.end() );
                }

                for( const PROBE_POINT& p : pts )
                {
                    if( !p.problems.empty() )
                    {
                        reason = p.problems[0];
                        break;
                    }
                }

                if( reason.empty() )
                    reason = "nothing a probe can reach";
            }

            out.left.push_back( { nt->net, reason } );
            continue;
        }

        taken.push_back( *c );
        out.picked.push_back( { nt->net, *c, probeSide( *c ) } );
    }

    out.label = "Assign " + std::to_string( out.picked.size() ) + " test point"
                + ( out.picked.size() == 1 ? "" : "s" );
    return out;
}


std::string TestpointCsv( const TESTPOINT_REPORT& aReport )
{
    auto q = []( const std::string& s )
    {
        if( s.find_first_of( "\",\n" ) == std::string::npos )
            return s;

        std::string o = "\"";

        for( char c : s )
            o += c == '"' ? std::string( "\"\"" ) : std::string( 1, c );

        return o + "\"";
    };

    std::string out = "Net,Kind,Reference,Pad,X (mm),Y (mm),Side,Size (mm),Status\n";

    for( const NET_TESTPOINTS& nt : aReport.nets )
    {
        for( const PROBE_POINT& p : nt.points )
        {
            std::string sides, probs;

            for( const std::string& s : p.sides )
                sides += ( sides.empty() ? "" : "+" ) + s;

            for( const std::string& s : p.problems )
                probs += ( probs.empty() ? "" : "; " ) + s;

            out += q( nt.net ) + "," + p.kind + "," + q( p.ref ) + "," + q( p.pad ) + "," + num( p.x ) + ","
                   + num( p.y ) + "," + sides + "," + num( p.size ) + "," + ( probs.empty() ? "ok" : q( probs ) )
                   + "\n";
        }

        if( nt.points.empty() )
        {
            out += q( nt.net ) + ",,,,,,,,"
                   + ( nt.status == "unreachable" ? "no point a probe can reach" : "no test point" ) + "\n";
        }
    }

    return out;
}


static nlohmann::json pointJson( const PROBE_POINT& p )
{
    return { { "kind", p.kind },   { "id", p.id },     { "ref", p.ref },     { "pad", p.pad },
             { "index", p.index }, { "x", p.x },       { "y", p.y },         { "sides", p.sides },
             { "size", p.size },   { "assigned", p.assigned }, { "problems", p.problems } };
}


nlohmann::json TestpointsJson( const BOARD* aBoard, const nlohmann::json& a )
{
    using json = nlohmann::json;
    TESTPOINT_RULES  R = TestpointRules( a.value( "rules", json::object() ) );
    TESTPOINT_REPORT rep = TestpointReport( aBoard, R );

    json nets = json::array();

    for( const NET_TESTPOINTS& nt : rep.nets )
    {
        json pts = json::array(), cands = json::array();

        for( const PROBE_POINT& p : nt.points )
            pts.push_back( pointJson( p ) );

        for( const PROBE_POINT& p : nt.candidates )
            cands.push_back( pointJson( p ) );

        nets.push_back( { { "net", nt.net },   { "pads", nt.pads },         { "status", nt.status },
                          { "points", pts },   { "candidates", cands },     { "problems", nt.problems } } );
    }

    json out = { { "rules",
                   { { "side", R.side },
                     { "minSize", R.minSize },
                     { "minPitch", R.minPitch },
                     { "edgeClearance", R.edgeClearance },
                     { "partClearance", R.partClearance },
                     { "componentPads", R.componentPads },
                     { "skipSinglePad", R.skipSinglePad } } },
                 { "nets", nets },
                 { "covered", rep.covered },
                 { "missing", rep.missing },
                 { "unreachable", rep.unreachable },
                 { "total", rep.total },
                 { "csv", TestpointCsv( rep ) } };

    if( a.value( "assign", false ) )
    {
        std::vector<std::string> want;

        if( a.contains( "nets" ) && a["nets"].is_array() )
        {
            for( const json& n : a["nets"] )
            {
                if( n.is_string() )
                    want.push_back( n.get<std::string>() );
            }
        }

        TESTPOINT_ASSIGNMENT as = AssignTestpoints( aBoard, R, want );
        json                 picked = json::array(), left = json::array();

        for( const TESTPOINT_PICK& p : as.picked )
            picked.push_back( { { "net", p.net }, { "point", pointJson( p.point ) }, { "side", p.probeSide } } );

        for( const auto& [net, why] : as.left )
            left.push_back( { { "net", net }, { "reason", why } } );

        out["assign"] = { { "picked", picked }, { "left", left }, { "label", as.label } };
    }

    return out;
}

} // namespace ANALYSIS
