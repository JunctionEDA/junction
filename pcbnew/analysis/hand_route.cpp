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

#include "hand_route.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <connectivity/connectivity_algo.h>
#include <connectivity/connectivity_data.h>
#include <connectivity/connectivity_items.h>
#include <footprint.h>
#include <geometry/shape_poly_set.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_track.h>
#include <zone.h>

#include "analysis_json.h"
#include "autoroute/ar_model.h"
#include "bga_fanout.h"
#include "pin_swap.h"

namespace ANALYSIS
{

using json = nlohmann::json;
using AR::Box;
using AR::MCluster;
using AR::MCond;
using AR::MDoc;
using AR::MItem;
using AR::MNet;
using AR::MPad;
using AR::Pt;
using AR::Shape;
using AR::ShapeP;

namespace
{

const double EPS = 1e-6;

Pt     add( const Pt& a, const Pt& b ) { return { a[0] + b[0], a[1] + b[1] }; }
Pt     sub( const Pt& a, const Pt& b ) { return { a[0] - b[0], a[1] - b[1] }; }
Pt     mul( const Pt& a, double k ) { return { a[0] * k, a[1] * k }; }
double dot( const Pt& a, const Pt& b ) { return a[0] * b[0] + a[1] * b[1]; }
double dist( const Pt& a, const Pt& b ) { return std::sqrt( ( a[0] - b[0] ) * ( a[0] - b[0] ) + ( a[1] - b[1] ) * ( a[1] - b[1] ) ); }
Pt     perp( const Pt& d ) { return { -d[1], d[0] }; }
double r4( double v ) { return std::round( v * 1e4 ) / 1e4; }
double r6( double v ) { return std::round( v * 1e6 ) / 1e6; }
json   pj( const Pt& p ) { return json::array( { r4( p[0] ), r4( p[1] ) } ); }

Pt unit( const Pt& a )
{
    const double l = std::sqrt( a[0] * a[0] + a[1] * a[1] );
    return l > 1e-12 ? Pt{ a[0] / l, a[1] / l } : Pt{ 1, 0 };
}

std::string str( const wxString& s ) { return std::string( s.ToUTF8() ); }

std::string bare( const std::string& n )
{
    return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n;
}

bool has( const std::vector<std::string>& v, const std::string& s )
{
    return std::find( v.begin(), v.end(), s ) != v.end();
}

bool readPt( const json& j, Pt& out )
{
    if( !j.is_array() || j.size() < 2 || !j[0].is_number() || !j[1].is_number() )
        return false;

    out = { j[0].get<double>(), j[1].get<double>() };
    return true;
}

std::vector<Pt> readPath( const json& j )
{
    std::vector<Pt> out;

    if( !j.is_array() )
        return out;

    for( const json& p : j )
    {
        Pt q;

        if( readPt( p, q ) && ( out.empty() || dist( out.back(), q ) > 1e-9 ) )
            out.push_back( q );
    }

    return out;
}

/// The net of the model by the name a person gives it (with or without the sheet's leading slash).
const MNet* netOf( const MDoc& D, const std::string& aName )
{
    if( const MNet* n = D.netlist.nets.get( aName ) )
        return n;

    if( const MNet* n = D.netlist.nets.get( "/" + aName ) )
        return n;

    for( const auto& [key, n] : D.netlist.nets )
    {
        if( bare( n.name ) == bare( aName ) || bare( key ) == bare( aName ) )
            return &n;
    }

    return nullptr;
}

const MItem* partOf( const MDoc& D, const std::string& aRef )
{
    for( const MItem& it : D.items )
    {
        if( it.kind == MItem::FOOTPRINT && it.ref == aRef )
            return &it;
    }

    return nullptr;
}

// ---------------------------------------------------------------- what a new track answers to

struct OB
{
    enum KIND { COPPER, HOLE, EDGE, KEEPOUT };

    KIND         kind = COPPER;
    ShapeP       shape;
    std::string  net;
    Box          bbox{};
    const MCond* cond = nullptr;
};

struct LAYER_RULES
{
    const MDoc*                   doc = nullptr;
    std::string                   layer;
    std::vector<OB>               obst;
    std::map<std::string, double> clr;

    double clearance( const std::string& aNet )
    {
        auto it = clr.find( aNet );

        if( it != clr.end() )
            return it->second;

        const double c = std::max( doc->settings.netClearance( aNet ), doc->settings.minClearance );
        clr[aNet] = c;
        return c;
    }

    double need( const std::string& aNet, const OB& o )
    {
        switch( o.kind )
        {
        case OB::EDGE: return doc->settings.edgeClearance;
        case OB::KEEPOUT: return 1e-4;
        case OB::HOLE: return doc->settings.hasHoleClearance ? doc->settings.holeClearance : clearance( aNet );
        default: return std::max( clearance( aNet ), clearance( o.net ) );
        }
    }
};

/// Everything on the layer a new track must keep its clearance from.  Pours are left out: a pour makes way for a
/// track when it refills (pour_islands then says what the refill cut off).
void readLayer( const MDoc& D, const std::string& aLayer, LAYER_RULES& R )
{
    R.doc = &D;
    R.layer = aLayer;

    auto push = [&]( OB::KIND k, ShapeP s, const std::string& net, const MCond* c )
    {
        if( !s )
            return;

        OB o;
        o.kind = k;
        o.shape = std::move( s );
        o.net = net;
        o.bbox = AR::shapeBBox( *o.shape );
        o.cond = c;
        R.obst.push_back( std::move( o ) );
    };

    for( const MCond& c : D.netlist.conductors )
    {
        if( c.kind != MCond::ZONE && has( c.layers, aLayer ) )
            push( OB::COPPER, c.shape, c.net, &c );

        // a drilled hole asks for the hole clearance from another net's track on every layer it passes
        if( c.kind == MCond::VIA && c.drill > 0 && !c.anchors.empty() && has( c.layers, aLayer ) )
            push( OB::HOLE, AR::roundPadShape( c.anchors.front()[0], c.anchors.front()[1], c.drill, c.drill, 0 ), c.net, &c );
        else if( c.kind == MCond::PAD && c.pad && c.pad->type == "thru_hole" && !c.pad->drill.empty() )
            push( OB::HOLE, AR::roundPadShape( c.pad->x, c.pad->y, c.pad->drill[0], c.pad->drill.size() > 1 ? c.pad->drill[1] : c.pad->drill[0], c.pad->rot ), c.net, &c );
    }

    for( const MItem& it : D.items )
    {
        if( it.kind == MItem::FOOTPRINT )
        {
            for( const MPad& p : it.pads )
            {
                if( p.type == "np_thru_hole" && !p.drill.empty() )
                {
                    const double w = p.drill[0], h = p.drill.size() > 1 ? p.drill[1] : p.drill[0];
                    push( OB::HOLE, AR::roundPadShape( p.x, p.y, w, h, p.rot ), std::string(), nullptr );
                }
            }
        }
        else if( it.kind == MItem::ZONE && it.zone.keepout && it.zone.noTracks
                 && ( it.zone.layers.empty() || has( it.zone.layers, aLayer ) ) )
        {
            for( const std::vector<Pt>& poly : it.zone.polygons )
                push( OB::KEEPOUT, AR::mk( Shape::Poly( poly, true ) ), std::string(), nullptr );
        }
    }

    for( const AR::MKeepoutShape& k : D.keepoutShapes )
    {
        if( k.pts.size() >= 3 && ( k.layers.empty() || has( k.layers, aLayer ) ) )
            push( OB::KEEPOUT, AR::mk( Shape::Poly( k.pts, true ) ), std::string(), nullptr );
    }

    for( const ShapeP& e : D.edgeShapes )
        push( OB::EDGE, e, std::string(), nullptr );
}

/// What an obstacle is, for a person: { kind, net, ref (a pad as "U1.A3"), at }.
json describe( const OB& o )
{
    json j = json::object();

    switch( o.kind )
    {
    case OB::EDGE: j["kind"] = "board edge"; break;
    case OB::KEEPOUT: j["kind"] = "keep-out"; break;
    default:
        if( o.kind == OB::HOLE && !o.cond )
        {
            j["kind"] = "hole";
            break;
        }

        if( o.cond )
        {
            switch( o.cond->kind )
            {
            case MCond::PAD: j["kind"] = o.kind == OB::HOLE ? "pad hole" : "pad"; break;
            case MCond::VIA: j["kind"] = o.kind == OB::HOLE ? "via hole" : "via"; break;
            default: j["kind"] = "track"; break;
            }

            if( o.cond->pad && o.cond->item )
                j["ref"] = o.cond->item->ref + "." + o.cond->pad->number;
            else if( o.cond->item && !o.cond->item->id.empty() )
                j["id"] = o.cond->item->id;

            if( !o.cond->anchors.empty() )
                j["at"] = pj( o.cond->anchors.front() );
        }
        else
        {
            j["kind"] = "copper";
        }

        if( !o.net.empty() )
            j["net"] = bare( o.net );
    }

    return j;
}

struct CLASH
{
    json   with;
    double gap = 0, need = 0;
    Pt     a{}, b{};
};

/// Every obstacle the segment comes too near, worst first.
void clashesOf( LAYER_RULES& R, const Pt& a, const Pt& b, double w, const std::string& aNet, std::vector<CLASH>& aOut )
{
    const MDoc& D = *R.doc;

    if( D.hasOutline && D.outline.size() >= 3
        && ( !AR::pointInPoly( D.outline, a[0], a[1] ) || !AR::pointInPoly( D.outline, b[0], b[1] ) ) )
    {
        aOut.push_back( { { { "kind", "outside the board" } }, 0, 0, a, b } );
    }

    const Shape  seg = Shape::Seg( a, b, w / 2 );
    const double reach = w / 2 + 2.0;
    const Box    bb{ std::min( a[0], b[0] ) - reach, std::min( a[1], b[1] ) - reach, std::max( a[0], b[0] ) + reach,
                     std::max( a[1], b[1] ) + reach };

    for( const OB& o : R.obst )
    {
        if( ( o.kind == OB::COPPER || o.kind == OB::HOLE ) && o.net == aNet && !aNet.empty() )
            continue;

        if( o.bbox[0] > bb[2] || o.bbox[2] < bb[0] || o.bbox[1] > bb[3] || o.bbox[3] < bb[1] )
            continue;

        const double need = R.need( aNet, o );
        const double gap = AR::shapeGap( seg, *o.shape );

        if( gap < need - EPS )
            aOut.push_back( { describe( o ), gap, need, a, b } );
    }
}

/// A polyline moved sideways by aOff (to the right of travel with y down), its corners mitred.
std::vector<Pt> offsetPath( const std::vector<Pt>& c, double aOff )
{
    std::vector<Pt> out;
    const size_t    n = c.size();

    if( n < 2 )
        return out;

    std::vector<Pt> dir( n - 1 );

    for( size_t i = 0; i + 1 < n; i++ )
        dir[i] = unit( sub( c[i + 1], c[i] ) );

    out.push_back( add( c[0], mul( perp( dir[0] ), aOff ) ) );

    for( size_t i = 1; i + 1 < n; i++ )
    {
        const Pt     n0 = perp( dir[i - 1] ), n1 = perp( dir[i] );
        const double den = 1 + dot( n0, n1 );

        if( den < 1e-6 )   // a U turn: no mitre
        {
            out.push_back( add( c[i], mul( n0, aOff ) ) );
            out.push_back( add( c[i], mul( n1, aOff ) ) );
            continue;
        }

        out.push_back( add( c[i], mul( add( n0, n1 ), aOff / den ) ) );
    }

    out.push_back( add( c[n - 1], mul( perp( dir[n - 2] ), aOff ) ) );
    return out;
}

std::vector<Pt> tidy( const std::vector<Pt>& p )
{
    std::vector<Pt> out;

    for( const Pt& q : p )
    {
        if( !out.empty() && dist( out.back(), q ) < 1e-7 )
            continue;

        if( out.size() >= 2 )
        {
            const Pt     u = sub( out.back(), out[out.size() - 2] ), v = sub( q, out.back() );
            const double cross = u[0] * v[1] - u[1] * v[0];

            if( std::abs( cross ) < 1e-9 * ( 1 + std::abs( dot( u, v ) ) ) && dot( u, v ) > 0 )
            {
                out.back() = q;
                continue;
            }
        }

        out.push_back( q );
    }

    return out;
}

double pathLength( const std::vector<Pt>& p )
{
    double l = 0;

    for( size_t i = 1; i < p.size(); i++ )
        l += dist( p[i - 1], p[i] );

    return l;
}

/// The grid arrays of the board as boxes round their pads (with half a pitch of margin).
struct ARRAY_BOX
{
    std::string ref;
    Box         box{};
    double      pitch = 0.8;
};

std::vector<ARRAY_BOX> arrayBoxes( const BOARD* aBoard )
{
    std::vector<ARRAY_BOX> out;

    for( const FOOTPRINT* fp : BgaFootprints( aBoard ) )
    {
        BGA_GRID g;
        BgaGrid( fp, g );
        ARRAY_BOX b;
        b.ref = str( fp->GetReference() );
        b.box = { 1e300, 1e300, -1e300, -1e300 };

        for( const PAD* pad : fp->Pads() )
        {
            const double x = pad->GetPosition().x / (double) pcbIUScale.IU_PER_MM;
            const double y = pad->GetPosition().y / (double) pcbIUScale.IU_PER_MM;
            b.box[0] = std::min( b.box[0], x );
            b.box[1] = std::min( b.box[1], y );
            b.box[2] = std::max( b.box[2], x );
            b.box[3] = std::max( b.box[3], y );
        }

        const double m = std::max( g.pitchX, g.pitchY ) / 2;
        b.pitch = std::max( g.pitchX, g.pitchY );
        b.box = { b.box[0] - m, b.box[1] - m, b.box[2] + m, b.box[3] + m };
        out.push_back( b );
    }

    return out;
}

bool inBox( const Box& b, const Pt& p )
{
    return p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
}

json segItem( const Pt& a, const Pt& b, double w, const std::string& layer, const std::string& net, int conn )
{
    return { { "kind", "segment" }, { "x1", r6( a[0] ) }, { "y1", r6( a[1] ) }, { "x2", r6( b[0] ) }, { "y2", r6( b[1] ) },
             { "width", w }, { "layer", layer }, { "netName", net }, { "conn", conn } };
}

double netWidth( const MDoc& D, const std::string& aNet )
{
    const AR::MNetclass nc = D.settings.netclassOf( aNet );
    return nc.hasTrack && nc.track_width > 0 ? nc.track_width : D.settings.trackWidth;
}

} // namespace


// ================================================================= lanes

json LanesJson( const BOARD* aBoard, const json& aRequest )
{
    if( !aRequest.contains( "nets" ) || !aRequest["nets"].is_array() || aRequest["nets"].empty() )
        return { { "error", "lanes: nets lists the nets in lane order (the first is the leftmost lane, walking from the first point of through to the last)." } };

    const std::string     layer = aRequest.value( "layer", std::string() );
    const std::vector<Pt> centre = readPath( aRequest.value( "through", json::array() ) );

    if( centre.size() < 2 )
        return { { "error", "lanes: through is the centre line of the bundle, [[x, y], ...] in mm, two points or more." } };

    std::unique_ptr<MDoc> docp = AR::ReadModel( aBoard );
    const MDoc&           D = *docp;

    if( layer.empty() || !has( D.copper, layer ) )
        return { { "error", "lanes: layer names the copper layer the bundle runs on (" + ( layer.empty() ? std::string( "missing" ) : layer + " is not a copper layer of this board" ) + ")." } };

    LAYER_RULES R;
    readLayer( D, layer, R );

    struct LANE
    {
        std::string     asked, net;
        const MNet*     mnet = nullptr;
        double          width = 0.2, off = 0;
        std::vector<Pt> pts;
        Pt              from{}, to{};
        std::string     problem;
        json            access;
        Pt              s{}, e{};
        std::vector<Pt> head, tail, body, a, b;
        bool            wayStart = false, wayEnd = false, aDone = false, bDone = false;
    };

    std::vector<LANE> lanes;
    json              notes = json::array();
    const size_t      n = aRequest["nets"].size();

    for( const json& j : aRequest["nets"] )
    {
        LANE l;
        l.asked = j.is_string() ? j.get<std::string>() : j.dump();
        l.mnet = netOf( D, l.asked );

        if( !l.mnet )
            return { { "error", "lanes: there is no net " + l.asked + " on the board." } };

        l.net = l.mnet->key;
        l.width = aRequest.contains( "width" ) && aRequest["width"].is_number() ? aRequest["width"].get<double>() : netWidth( D, l.net );
        lanes.push_back( l );
    }

    for( size_t i = 0; i < n; i++ )
    {
        for( size_t k = i + 1; k < n; k++ )
        {
            if( lanes[i].net == lanes[k].net )
                return { { "error", "lanes: " + lanes[i].asked + " is listed twice." } };
        }
    }

    // ---- the lanes' offsets across the bundle
    double maxClr = 0, maxW = 0;

    for( LANE& l : lanes )
    {
        maxClr = std::max( maxClr, R.clearance( l.net ) );
        maxW = std::max( maxW, l.width );
    }

    double pitch = aRequest.contains( "pitch" ) && aRequest["pitch"].is_number() ? aRequest["pitch"].get<double>() : maxW + maxClr;

    if( aRequest.contains( "offsets" ) && aRequest["offsets"].is_array() )
    {
        if( aRequest["offsets"].size() != n )
            return { { "error", "lanes: offsets needs one number per net (mm across the centre line, negative to the left)." } };

        for( size_t i = 0; i < n; i++ )
            lanes[i].off = aRequest["offsets"][i].get<double>();
    }
    else
    {
        for( size_t i = 0; i < n; i++ )
            lanes[i].off = ( (double) i - ( (double) n - 1 ) / 2 ) * pitch;
    }

    // the two halves of a differential pair in neighbouring lanes run coupled, at the pair's own gap
    if( !( aRequest.contains( "offsets" ) && aRequest["offsets"].is_array() ) && aRequest.value( "couple_pairs", true ) )
    {
        for( size_t i = 0; i + 1 < n; i++ )
        {
            const std::string p0 = bare( lanes[i].net ), p1 = bare( lanes[i + 1].net );
            bool              mates = false;

            for( const auto& [x, y] : std::vector<std::pair<std::string, std::string>>{ { "_P", "_N" }, { "_p", "_n" }, { "+", "-" }, { "P", "N" } } )
            {
                for( const auto& [u, v] : { std::pair<std::string, std::string>{ p0, p1 }, std::pair<std::string, std::string>{ p1, p0 } } )
                {
                    mates = mates || ( u.size() > x.size() && u.compare( u.size() - x.size(), x.size(), x ) == 0
                                       && v == u.substr( 0, u.size() - x.size() ) + y );
                }
            }

            if( !mates )
                continue;

            const AR::MNetclass nc = D.settings.netclassOf( lanes[i].net );
            const double        gap = std::max( nc.hasDpGap && nc.diff_pair_gap > 0 ? nc.diff_pair_gap : R.clearance( lanes[i].net ), R.clearance( lanes[i].net ) );
            const double        mid = ( lanes[i].off + lanes[i + 1].off ) / 2, half = ( ( lanes[i].width + lanes[i + 1].width ) / 2 + gap ) / 2;

            if( 2 * half < std::abs( lanes[i + 1].off - lanes[i].off ) )
            {
                lanes[i].off = mid - half;
                lanes[i + 1].off = mid + half;
                notes.push_back( p0 + " and " + p1 + " run coupled, " + JsNumber( r4( gap ) ) + " mm apart." );
            }

            i++;
        }
    }

    double room = std::numeric_limits<double>::infinity();

    for( size_t i = 0; i + 1 < n; i++ )
    {
        const double gap = std::abs( lanes[i + 1].off - lanes[i].off ) - ( lanes[i].width + lanes[i + 1].width ) / 2;
        room = std::min( room, gap - std::max( R.clearance( lanes[i].net ), R.clearance( lanes[i + 1].net ) ) );
    }

    const std::vector<ARRAY_BOX> arrays = arrayBoxes( aBoard );
    const std::string            joinMode = aRequest.value( "join", std::string( "auto" ) );
    const json                   ends = aRequest.value( "ends", json::object() );
    const json                   ways = aRequest.value( "waypoints", json::object() );
    const Pt                     d0 = unit( sub( centre[1], centre[0] ) );
    const Pt                     d1 = unit( sub( centre[centre.size() - 2], centre.back() ) );   // looking back from the end

    auto asked = [&]( const json& j, const LANE& l ) -> const json*
    {
        if( !j.is_object() )
            return nullptr;

        for( const std::string& k : { l.asked, bare( l.net ), l.net } )
        {
            if( j.contains( k ) )
                return &j[k];
        }

        return nullptr;
    };

    /// From a pad or via S onto the lane's end L (the lane leaves L along d): a straight run and one 45 degree jog.
    auto join = [&]( const Pt& S0, const Pt& L, const Pt& d, std::vector<Pt>& out, std::string& problem ) -> bool
    {
        const Pt     nrm = perp( d );
        const Pt     delta = sub( L, S0 );
        const double al = dot( delta, d ), ac = dot( delta, nrm ), jog = std::abs( ac );

        out.push_back( S0 );

        if( jog < 1e-6 )
        {
            if( al < -1e-6 )
            {
                problem = "its end lies past the start of the lane: move the first point of through back, or give waypoints";
                return false;
            }

            return true;
        }

        if( al < jog - 1e-6 )
        {
            problem = "the lane begins " + JsNumber( r4( al ) ) + " mm along from its end but lies " + JsNumber( r4( jog ) )
                      + " mm to the side: a 45 degree jog needs at least that much run (move the first point of through, or give waypoints)";
            return false;
        }

        bool early = joinMode == "early";

        if( joinMode == "auto" )
        {
            for( const ARRAY_BOX& b : arrays )
                early = early || inBox( b.box, S0 );
        }

        if( early )
            out.push_back( add( S0, add( mul( d, jog ), mul( nrm, ac ) ) ) );
        else
            out.push_back( add( S0, mul( d, al - jog ) ) );

        return true;
    };

    for( LANE& l : lanes )
    {
        const std::vector<Pt> body = offsetPath( centre, l.off );
        const Pt              L0 = body.front(), L1 = body.back();

        // ---- the two ends: what the net has on this layer nearest each end of the lane, in two different islands
        struct NEAR_
        {
            double d = std::numeric_limits<double>::infinity();
            Pt     p{};
            bool   ok = false;
        };

        const size_t      nc = l.mnet->clusters.size();
        std::vector<NEAR_> ns( nc ), ne( nc );
        bool              anyOnLayer = false;

        for( size_t i = 0; i < nc; i++ )
        {
            for( const MCond* c : l.mnet->clusters[i]->items )
            {
                if( c->kind == MCond::ZONE || !has( c->layers, layer ) )
                    continue;

                anyOnLayer = true;

                for( const Pt& p : c->anchors )
                {
                    if( dist( p, L0 ) < ns[i].d )
                        ns[i] = { dist( p, L0 ), p, true };

                    if( dist( p, L1 ) < ne[i].d )
                        ne[i] = { dist( p, L1 ), p, true };
                }
            }
        }

        bool   haveFrom = false, haveTo = false;
        double best = std::numeric_limits<double>::infinity();

        for( size_t i = 0; i < nc; i++ )
        {
            for( size_t k = 0; k < nc; k++ )
            {
                if( ( i == k && nc > 1 ) || !ns[i].ok || !ne[k].ok )
                    continue;

                if( i == k && dist( ns[i].p, ne[k].p ) < 1e-6 )
                    continue;

                if( ns[i].d + ne[k].d < best )
                {
                    best = ns[i].d + ne[k].d;
                    l.from = ns[i].p;
                    l.to = ne[k].p;
                    haveFrom = haveTo = true;
                }
            }
        }

        if( const json* e = asked( ends, l ) )
        {
            Pt p;

            if( e->contains( "from" ) && readPt( ( *e )["from"], p ) )
            {
                l.from = p;
                haveFrom = true;
            }

            if( e->contains( "to" ) && readPt( ( *e )["to"], p ) )
            {
                l.to = p;
                haveTo = true;
            }
        }

        if( !haveFrom || !haveTo )
        {
            // say where the net is, so the caller knows what to fan out
            json where = json::array();

            for( const MCluster* cl : l.mnet->clusters )
            {
                for( const MCond* c : cl->items )
                {
                    if( c->kind == MCond::PAD && c->pad && c->item )
                        where.push_back( { { "pad", c->item->ref + "." + c->pad->number }, { "layers", c->layers }, { "at", pj( { c->pad->x, c->pad->y } ) } } );
                }
            }

            l.access = where;
            l.problem = anyOnLayer ? "only one end of the net reaches " + layer + ": the other end needs a via (fan it out first), or give ends"
                                   : "nothing of the net is on " + layer + ": its pads need vias first (fan them out), or pick the layer its pads are on";
            continue;
        }

        if( nc == 1 )
            notes.push_back( bare( l.net ) + " is already connected; its lane is laid between the two ends found on " + layer + "." );

        // ---- pad, waypoints, [way out of the array], jog, lane, jog, [way in], waypoints, pad
        l.s = l.from;
        l.e = l.to;
        l.body = body;

        const json* w = asked( ways, l );

        if( w && w->contains( "start" ) )
        {
            for( const Pt& q : readPath( ( *w )["start"] ) )
            {
                l.head.push_back( l.s );
                l.s = q;
                l.wayStart = true;
            }
        }

        if( w && w->contains( "end" ) )
        {
            // listed walking from the lane to the pad
            std::vector<Pt> q = readPath( ( *w )["end"] );

            for( auto it = q.rbegin(); it != q.rend(); ++it )
            {
                l.tail.push_back( l.e );
                l.e = *it;
                l.wayEnd = true;
            }
        }
    }

    // ---- out of a grid array: each net takes a street (a free line between the via rows) and fans onto its lane
    //
    // Nothing is searched for.  In lane order each net takes the first free street within reach of its via that
    // keeps the order (so no two ways out cross), runs straight out of the array on it, and jogs once onto its lane;
    // the jogs are staggered so that neighbours keep their clearance.  A net with no street left is reported with
    // what holds the streets round it: move it to another layer, another lane position, or give it waypoints.
    const std::string escapeMode = aRequest.value( "escape", std::string( "auto" ) );
    const double      scan = 0.025;

    auto escape = [&]( bool aStart )
    {
        const Pt d = aStart ? d0 : d1;   // along the lane, away from this end

        if( escapeMode == "none" || ( std::abs( d[0] ) < 0.9999 && std::abs( d[1] ) < 0.9999 ) )
            return;

        const Pt nrm = perp( d );
        auto     T = [&]( const Pt& q ) { return dot( q, d ); };
        auto     C = [&]( const Pt& q ) { return dot( q, nrm ); };
        auto     P = [&]( double t, double c ) { return add( mul( d, t ), mul( nrm, c ) ); };

        for( const ARRAY_BOX& ab : arrays )
        {
            struct E
            {
                size_t          i = 0;
                double          tS = 0, cS = 0, cL = 0, tEnd = 0, c = 0, t = 0;
                bool            seated = false;
                std::vector<Pt> path;
            };

            std::vector<E> es;
            const Box      bx{ ab.box[0] - 0.05, ab.box[1] - 0.05, ab.box[2] + 0.05, ab.box[3] + 0.05 };

            for( size_t i = 0; i < n; i++ )
            {
                LANE& l = lanes[i];

                if( !l.problem.empty() || ( aStart ? l.wayStart : l.wayEnd ) || ( aStart ? l.aDone : l.bDone ) )
                    continue;

                const Pt S0 = aStart ? l.s : l.e;

                if( !inBox( bx, S0 ) )
                    continue;

                E e;
                e.i = i;
                e.tS = T( S0 );
                e.cS = C( S0 );
                e.cL = C( aStart ? l.body.front() : l.body.back() );
                e.tEnd = l.body.size() > 2 ? T( aStart ? l.body[1] : l.body[l.body.size() - 2] ) : T( aStart ? l.body.back() : l.body.front() );
                es.push_back( e );
            }

            if( es.empty() )
                continue;

            std::stable_sort( es.begin(), es.end(), []( const E& x, const E& y ) { return x.cL < y.cL; } );

            double tExit = -1e300, tDeep = 1e300, cMin = 1e300, cMax = -1e300, wMax = 0, clrMax = 0;

            for( const Pt& q : { Pt{ ab.box[0], ab.box[1] }, Pt{ ab.box[2], ab.box[1] }, Pt{ ab.box[0], ab.box[3] }, Pt{ ab.box[2], ab.box[3] } } )
                tExit = std::max( tExit, T( q ) );

            for( const E& e : es )
            {
                tDeep = std::min( tDeep, e.tS );
                cMin = std::min( cMin, e.cS );
                cMax = std::max( cMax, e.cS );
                wMax = std::max( wMax, lanes[e.i].width );
                clrMax = std::max( clrMax, R.clearance( lanes[e.i].net ) );
            }

            const double reach = aRequest.contains( "reach" ) && aRequest["reach"].is_number() ? aRequest["reach"].get<double>() : ab.pitch;
            const double slotPitch = wMax + clrMax;
            tExit += wMax / 2 + clrMax;

            // the streets: the lines across the array a track of any net could run on from the deepest via out
            std::vector<double> slots;
            {
                double from = 0;
                bool   open = false;
                auto   close = [&]( double to )
                {
                    const int    k = (int) std::floor( ( to - from ) / slotPitch + 1e-6 ) + 1;
                    const double first = ( from + to ) / 2 - ( k - 1 ) * slotPitch / 2;

                    for( int j = 0; j < k; j++ )
                        slots.push_back( first + j * slotPitch );
                };

                for( double c = cMin - reach; c <= cMax + reach + 1e-9; c += scan )
                {
                    std::vector<CLASH> found;
                    clashesOf( R, P( tDeep, c ), P( tExit, c ), wMax, std::string(), found );

                    if( found.empty() && !open )
                    {
                        open = true;
                        from = c;
                    }
                    else if( !found.empty() && open )
                    {
                        open = false;
                        close( c - scan );
                    }
                }

                if( open )
                    close( cMax + reach );
            }

            // each net's way onto a line: one 45 degree step from its via, then straight out
            auto stub = [&]( const E& e, double c ) -> std::vector<Pt>
            {
                std::vector<Pt> q{ P( e.tS, e.cS ) };
                const double    side = std::abs( c - e.cS );

                if( side > 1e-6 )
                    q.push_back( P( e.tS + side, c ) );

                return q;
            };

            auto blockedBy = [&]( const E& e, double c ) -> json
            {
                const double side = std::abs( c - e.cS );

                if( e.tS + side > tExit - 1e-6 )
                    return { { "kind", "no run left before the edge of the array" } };

                std::vector<Pt>    q = stub( e, c );
                std::vector<CLASH> found;
                q.push_back( P( tExit, c ) );

                for( size_t k = 1; k < q.size(); k++ )
                    clashesOf( R, q[k - 1], q[k], lanes[e.i].width, lanes[e.i].net, found );

                if( found.empty() )
                    return nullptr;

                std::stable_sort( found.begin(), found.end(), []( const CLASH& x, const CLASH& y ) { return x.need - x.gap > y.need - y.gap; } );
                return found.front().with;
            };

            double      prev = -1e300, prevW = 0;
            std::string prevNet;

            for( E& e : es )
            {
                LANE&               l = lanes[e.i];
                std::vector<double> cand{ e.cS };

                for( double c : slots )
                {
                    if( std::abs( c - e.cS ) <= reach + 1e-6 )
                        cand.push_back( c );
                }

                // The shared slots are free all the way from the deepest via of the bundle.  A net nearer the edge
                // has more room than that (a wider via further in does not concern it), so it is also offered the
                // lines that are free along its own run: the middle of each free stretch, and its two ends.
                {
                    double from = 0;
                    bool   open = false;
                    auto   own = [&]( double a, double b )
                    {
                        const int    k = (int) std::floor( ( b - a ) / slotPitch + 1e-6 ) + 1;
                        const double first = ( a + b ) / 2 - ( k - 1 ) * slotPitch / 2;

                        for( int j = 0; j < k; j++ )
                            cand.push_back( first + j * slotPitch );

                        cand.push_back( a );
                        cand.push_back( b );
                    };

                    const int steps = (int) std::floor( 2 * reach / scan + 1e-6 );

                    auto freeAt = [&]( double c ) -> bool
                    {
                        const double       side = std::abs( c - e.cS );
                        std::vector<CLASH> found;

                        if( e.tS + side > tExit - 1e-6 )
                            return false;

                        clashesOf( R, P( e.tS + side, c ), P( tExit, c ), l.width, l.net, found );
                        return found.empty();
                    };

                    // where a free stretch really begins and ends: between a blocked scan line and a free one, by
                    // halving (a street that holds two tracks exactly has no room to lose to the scan step)
                    auto edge = [&]( double aBlocked, double aFree ) -> double
                    {
                        for( int k = 0; k < 8; k++ )
                        {
                            const double mid = ( aBlocked + aFree ) / 2;

                            if( freeAt( mid ) )
                                aFree = mid;
                            else
                                aBlocked = mid;
                        }

                        return aFree;
                    };

                    double last = 0;

                    for( int j = 0; j <= steps; j++ )
                    {
                        const double c = e.cS - reach + j * scan;
                        const bool   isFree = freeAt( c );

                        if( isFree && !open )
                        {
                            open = true;
                            from = j > 0 ? edge( c - scan, c ) : c;
                        }
                        else if( !isFree && open )
                        {
                            open = false;
                            own( from, edge( c, last ) );
                        }

                        if( isFree )
                            last = c;
                    }

                    if( open )
                        own( from, last );
                }

                std::sort( cand.begin(), cand.end() );
                cand.erase( std::unique( cand.begin(), cand.end(), []( double x, double y ) { return std::abs( x - y ) < 1e-6; } ), cand.end() );
                json why = json::array();

                for( double c : cand )
                {
                    if( std::abs( c - e.cS ) > reach + 1e-6 )
                        continue;

                    const double need = prevNet.empty() ? 0 : ( l.width + prevW ) / 2 + std::max( R.clearance( l.net ), R.clearance( prevNet ) );

                    if( c < prev + need - 1e-6 )
                    {
                        why.push_back( { { "street", pj( P( tExit, c ) ) }, { "taken_by", bare( prevNet ) } } );
                        continue;
                    }

                    const json blocked = blockedBy( e, c );

                    if( !blocked.is_null() )
                    {
                        why.push_back( { { "street", pj( P( tExit, c ) ) }, { "blocked_by", blocked } } );
                        continue;
                    }

                    // the nets already on their streets: this one's way out must not cross or crowd theirs (a net
                    // further in would otherwise run through the step a nearer one takes up to its via)
                    std::string crowd;
                    {
                        std::vector<Pt> q = stub( e, c );
                        q.push_back( P( tExit, c ) );

                        // a neighbour brought in by waypoints is where it was put: its way in is in the way too
                        for( size_t m = 0; m < n && crowd.empty(); m++ )
                        {
                            const LANE& ol = lanes[m];

                            if( m == e.i || !( aStart ? ol.wayStart : ol.wayEnd ) || ol.body.size() < 2 )
                                continue;

                            std::vector<Pt> oq = aStart ? ol.head : ol.tail;
                            oq.push_back( aStart ? ol.s : ol.e );
                            oq.push_back( aStart ? ol.body.front() : ol.body.back() );
                            oq.push_back( aStart ? ol.body[1] : ol.body[ol.body.size() - 2] );

                            const double need2 = std::max( R.clearance( l.net ), R.clearance( ol.net ) );

                            for( size_t a2 = 1; a2 < q.size() && crowd.empty(); a2++ )
                            {
                                for( size_t b2 = 1; b2 < oq.size(); b2++ )
                                {
                                    if( dist( oq[b2 - 1], oq[b2] ) < 1e-9 )
                                        continue;

                                    if( AR::shapeGap( Shape::Seg( q[a2 - 1], q[a2], l.width / 2 ), Shape::Seg( oq[b2 - 1], oq[b2], ol.width / 2 ) ) < need2 - EPS )
                                    {
                                        crowd = ol.net;
                                        break;
                                    }
                                }
                            }
                        }

                        for( const E& o : es )
                        {
                            if( !o.seated || &o == &e || !crowd.empty() )
                                continue;

                            const LANE&     ol = lanes[o.i];
                            std::vector<Pt> oq = stub( o, o.c );
                            const double    need2 = std::max( R.clearance( l.net ), R.clearance( ol.net ) );
                            oq.push_back( P( tExit, o.c ) );

                            for( size_t a2 = 1; a2 < q.size() && crowd.empty(); a2++ )
                            {
                                for( size_t b2 = 1; b2 < oq.size(); b2++ )
                                {
                                    if( AR::shapeGap( Shape::Seg( q[a2 - 1], q[a2], l.width / 2 ), Shape::Seg( oq[b2 - 1], oq[b2], ol.width / 2 ) ) < need2 - EPS )
                                    {
                                        crowd = ol.net;
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    if( !crowd.empty() )
                    {
                        why.push_back( { { "street", pj( P( tExit, c ) ) }, { "taken_by", bare( crowd ) } } );
                        continue;
                    }

                    e.c = c;
                    e.seated = true;
                    break;
                }

                if( !e.seated )
                {
                    l.problem = std::string( aStart ? "start" : "end" ) + ": no free street out of " + ab.ref + " on " + layer
                                + " for this net in this lane order (within " + JsNumber( r4( reach ) )
                                + " mm of its via): put it on another layer, change its place in the order, raise reach, or give waypoints";
                    l.access = why;
                    continue;
                }

                prev = e.c;
                prevW = l.width;
                prevNet = l.net;
            }

            // the fan: where each net leaves its street for its lane, staggered so neighbours keep their clearance
            auto pathOf = [&]( const E& e, double t ) -> std::vector<Pt>
            {
                std::vector<Pt> q = stub( e, e.c );
                const double    jog = std::abs( e.cL - e.c );

                if( jog > 1e-6 )
                {
                    q.push_back( P( t, e.c ) );
                    q.push_back( P( t + jog, e.cL ) );
                }
                else
                {
                    q.push_back( P( t, e.cL ) );
                }

                return q;
            };

            // Two neighbours that jog the same way would run their diagonals too close when they leave their streets
            // level, so the one in front jogs first and the one behind a little later.  Hence the order: the nets
            // jogging towards the far side from the farthest in, then the others from the nearest in.
            auto fan = [&]( std::vector<E>& v )
            {
                std::vector<size_t> order;

                for( size_t k = v.size(); k-- > 0; )
                {
                    if( v[k].cL - v[k].c > 1e-6 )
                        order.push_back( k );
                }

                for( size_t k = 0; k < v.size(); k++ )
                {
                    if( v[k].cL - v[k].c <= 1e-6 )
                        order.push_back( k );
                }

                std::vector<size_t> done;

                for( size_t k : order )
                {
                    E& e = v[k];

                    if( !e.seated )
                        continue;

                    const LANE&  l = lanes[e.i];
                    const double jog = std::abs( e.cL - e.c );
                    const double t0 = std::max( tExit, e.tS + std::abs( e.c - e.cS ) );
                    bool         ok = false;

                    for( double t = t0; t + jog <= e.tEnd + 1e-6 && !ok; t += 0.05 )
                    {
                        std::vector<Pt> q = pathOf( e, t );
                        q.push_back( P( std::max( e.tEnd, t + jog ), e.cL ) );
                        ok = true;

                        for( size_t a2 = 1; a2 < q.size() && ok; a2++ )
                        {
                            if( dist( q[a2 - 1], q[a2] ) < 1e-9 )
                                continue;

                            if( a2 + 1 < q.size() )   // (the lane itself is checked with everything else below)
                            {
                                std::vector<CLASH> found;
                                clashesOf( R, q[a2 - 1], q[a2], l.width, l.net, found );
                                ok = found.empty();
                            }

                            const Shape seg = Shape::Seg( q[a2 - 1], q[a2], l.width / 2 );

                            for( size_t m : done )
                            {
                                const LANE&  o = lanes[v[m].i];
                                const double need = std::max( R.clearance( l.net ), R.clearance( o.net ) );

                                for( size_t b2 = 1; b2 < v[m].path.size() && ok; b2++ )
                                    ok = AR::shapeGap( seg, Shape::Seg( v[m].path[b2 - 1], v[m].path[b2], o.width / 2 ) ) >= need - EPS;
                            }
                        }

                        if( ok )
                            e.t = t;
                    }

                    if( !ok )
                        e.t = t0;

                    e.path = pathOf( e, e.t );
                    e.path.push_back( P( std::max( e.tEnd, e.t + jog ), e.cL ) );
                    done.push_back( k );
                }
            };

            std::vector<E>& best = es;
            fan( best );

            for( E& e : best )
            {
                if( !e.seated )
                    continue;

                LANE&           l = lanes[e.i];
                std::vector<Pt> q = pathOf( e, e.t );

                if( aStart )
                {
                    l.a = q;
                    l.aDone = true;
                }
                else
                {
                    l.b = q;
                    l.bDone = true;
                }
            }
        }
    };

    escape( true );
    escape( false );

    for( LANE& l : lanes )
    {
        if( !l.problem.empty() )
            continue;

        std::string why;

        if( !l.aDone )
        {
            if( !join( l.s, l.body.front(), d0, l.a, why ) )
            {
                l.problem = "start: " + why;
                continue;
            }

            l.a.push_back( l.body.front() );
        }

        if( !l.bDone )
        {
            if( !join( l.e, l.body.back(), d1, l.b, why ) )
            {
                l.problem = "end: " + why;
                continue;
            }

            l.b.push_back( l.body.back() );
        }

        // the lane must still run forward between where the two ends land on it
        const Pt     la = l.a.back(), lb = l.b.back();
        const Pt     n1 = l.body.size() > 2 ? l.body[1] : lb, n2 = l.body.size() > 2 ? l.body[l.body.size() - 2] : la;

        if( dot( sub( n1, la ), d0 ) < -1e-6 || dot( sub( n2, lb ), d1 ) < -1e-6 )
        {
            l.problem = "no room: the ways onto the lane at its two ends overlap (" + JsNumber( r4( std::max( -dot( sub( n1, la ), d0 ), -dot( sub( n2, lb ), d1 ) ) ) )
                        + " mm short): lengthen through, bring the lanes nearer the streets (offsets), or use fewer lanes here";
            continue;
        }

        std::vector<Pt> pts = l.head;
        pts.insert( pts.end(), l.a.begin(), l.a.end() );

        if( l.body.size() > 2 )
            pts.insert( pts.end(), l.body.begin() + 1, l.body.end() - 1 );

        pts.insert( pts.end(), l.b.rbegin(), l.b.rend() );
        pts.insert( pts.end(), l.tail.rbegin(), l.tail.rend() );
        l.pts = tidy( pts );

        // What is checked below must be the copper that is drawn.  The edit that lays a track cuts every bend of 90
        // degrees or sharper with a 45 degree piece, so the same cut is made here first; a hook too short to cut (a
        // pad that lies a hair off its lane) is taken out instead.
        auto sharp = [&]( size_t j, double& la, double& lb )
        {
            const Pt a = sub( l.pts[j - 1], l.pts[j] ), b = sub( l.pts[j + 1], l.pts[j] );
            la = std::hypot( a[0], a[1] );
            lb = std::hypot( b[0], b[1] );
            return la > 1e-6 && lb > 1e-6 && dot( a, b ) / ( la * lb ) >= std::cos( 91 * M_PI / 180 );
        };

        auto r6 = []( double x ) { return std::round( x * 1e6 ) / 1e6; };

        // points a hair apart hide a corner from the test above (and would be drawn as a track of no length)
        auto merge = [&]()
        {
            std::vector<Pt> out;

            for( size_t k = 0; k < l.pts.size(); k++ )
            {
                if( !out.empty() && dist( out.back(), l.pts[k] ) <= 1e-4 )
                {
                    if( k + 1 == l.pts.size() && out.size() > 1 )
                        out.back() = l.pts[k];   // the end stays where the pad is

                    continue;
                }

                out.push_back( l.pts[k] );
            }

            l.pts = tidy( out );
        };

        merge();

        // two bends close together leave their cuts meeting at a new corner: go round until none is left
        for( int round = 0; round < 8; round++ )
        {
            for( bool again = true; again && l.pts.size() > 2; )
            {
                again = false;

                for( size_t j = 1; j + 1 < l.pts.size(); j++ )
                {
                    double la, lb;

                    if( sharp( j, la, lb ) && std::min( la, lb ) < l.width )
                    {
                        l.pts.erase( l.pts.begin() + j );
                        merge();
                        again = true;
                        break;
                    }
                }
            }

            bool cut = false;

            for( size_t j = l.pts.size() >= 2 ? l.pts.size() - 2 : 0; j >= 1; j-- )
            {
                double la, lb;

                if( !sharp( j, la, lb ) )
                    continue;

                const double d = std::min( { 1.0, 3 * l.width, la / 2, lb / 2 } );
                const Pt     v = l.pts[j], a = l.pts[j - 1], b = l.pts[j + 1];
                const Pt     c0{ r6( v[0] + ( a[0] - v[0] ) / la * d ), r6( v[1] + ( a[1] - v[1] ) / la * d ) };
                const Pt     c1{ r6( v[0] + ( b[0] - v[0] ) / lb * d ), r6( v[1] + ( b[1] - v[1] ) / lb * d ) };

                l.pts[j] = c0;
                l.pts.insert( l.pts.begin() + j + 1, c1 );
                cut = true;
            }

            if( !cut )
                break;

            merge();
        }
    }

    // ---- everything in the way, in one answer
    json   clashes = json::array();
    size_t clashCount = 0;
    bool   fits = true;

    for( size_t i = 0; i < n; i++ )
    {
        LANE& l = lanes[i];

        if( !l.problem.empty() )
        {
            fits = false;
            json c = { { "net", bare( l.net ) }, { "lane", (int) i }, { "problem", l.problem } };

            if( !l.access.is_null() )
                c[l.problem.find( "no free street" ) != std::string::npos ? "streets" : "pads"] = l.access;

            clashes.push_back( c );
            clashCount++;
            continue;
        }

        // the worst clash with each thing in the way
        std::map<std::string, CLASH> worst;

        for( size_t k = 1; k < l.pts.size(); k++ )
        {
            std::vector<CLASH> found;
            clashesOf( R, l.pts[k - 1], l.pts[k], l.width, l.net, found );

            for( size_t m = 0; m < n; m++ )
            {
                const LANE& o = lanes[m];

                if( m == i || !o.problem.empty() )
                    continue;

                const Shape  seg = Shape::Seg( l.pts[k - 1], l.pts[k], l.width / 2 );
                const double need = std::max( R.clearance( l.net ), R.clearance( o.net ) );

                for( size_t q = 1; q < o.pts.size(); q++ )
                {
                    const double gap = AR::shapeGap( seg, Shape::Seg( o.pts[q - 1], o.pts[q], o.width / 2 ) );

                    if( gap < need - EPS && m > i )   // each pair once
                        found.push_back( { { { "kind", "lane" }, { "net", bare( o.net ) } }, gap, need, l.pts[k - 1], l.pts[k] } );
                }
            }

            for( const CLASH& c : found )
            {
                const std::string key = c.with.dump();
                auto              it = worst.find( key );

                if( it == worst.end() || c.gap < it->second.gap )
                    worst[key] = c;
            }
        }

        for( const auto& [key, c] : worst )
        {
            fits = false;
            clashCount++;

            if( clashes.size() < 300 )
            {
                clashes.push_back( { { "net", bare( l.net ) }, { "lane", (int) i }, { "segment", json::array( { pj( c.a ), pj( c.b ) } ) },
                                     { "with", c.with }, { "gap_mm", r4( c.gap ) }, { "need_mm", r4( c.need ) },
                                     { "short_mm", r4( c.need - c.gap ) } } );
            }
        }
    }

    const bool force = aRequest.value( "force", false );
    json       items = json::array(), out = json::array();
    int        conn = 0;

    for( size_t i = 0; i < n; i++ )
    {
        const LANE& l = lanes[i];
        json        row = { { "net", bare( l.net ) }, { "lane", (int) i }, { "offset_mm", r4( l.off ) }, { "width_mm", l.width } };

        if( l.problem.empty() )
        {
            json   pts = json::array();
            double longest = 0;
            size_t at = 0;

            // a point twice in a row would be drawn as a track of no length (the rules check calls that a crossing)
            std::vector<Pt> path;

            for( const Pt& q : l.pts )
            {
                if( path.empty() || dist( path.back(), q ) > 1e-4 )
                    path.push_back( q );
            }

            for( size_t k = 0; k < path.size(); k++ )
            {
                pts.push_back( pj( path[k] ) );

                if( k > 0 && dist( path[k - 1], path[k] ) > longest )
                {
                    longest = dist( path[k - 1], path[k] );
                    at = k;
                }
            }

            row["from"] = pj( l.from );
            row["to"] = pj( l.to );
            row["length_mm"] = r4( pathLength( path ) );
            row["points"] = pts;

            if( at > 0 )
                row["longest_run"] = { { "from", pj( path[at - 1] ) }, { "to", pj( path[at] ) }, { "length_mm", r4( longest ) } };

            if( fits || force )
            {
                for( size_t k = 1; k < l.pts.size(); k++ )
                    items.push_back( segItem( l.pts[k - 1], l.pts[k], l.width, layer, l.net, conn ) );
            }
        }
        else
        {
            row["problem"] = l.problem;
        }

        conn++;
        out.push_back( row );
    }

    json res = { { "fits", fits }, { "layer", layer }, { "pitch_mm", r4( pitch ) }, { "items", items }, { "lanes", out }, { "clashes", clashes },
                 { "clash_count", (int) clashCount }, { "notes", notes } };

    if( std::isfinite( room ) )
        res["room_mm"] = r4( room );

    return res;
}


// ================================================================= planar order

namespace
{

struct END
{
    std::string pad;
    Pt          at{};
    bool        via = false;
    bool        ok = false;
    double      viaSize = 0, viaDrill = 0;   ///< of the fan-out via, when there is one
};

/// Where a net leaves a part: the via its pad is fanned out to (the nearest via of the pad's island within reach), else the pad.
END escapeOf( const MDoc& D, const MNet& aNet, const MItem& aPart, const Pt& aToward, const std::string& aOnlyPad = "" )
{
    END           out;
    const MPad*   pick = nullptr;
    double        best = std::numeric_limits<double>::infinity();

    for( const MPad& p : aPart.pads )
    {
        if( p.net != aNet.key && p.net != aNet.name )
            continue;

        if( !aOnlyPad.empty() && p.number != aOnlyPad )
            continue;

        const double d = dist( { p.x, p.y }, aToward );

        if( d < best )
        {
            best = d;
            pick = &p;
        }
    }

    if( !pick )
        return out;

    out.ok = true;
    out.pad = pick->number;
    out.at = { pick->x, pick->y };

    for( const MCluster* cl : aNet.clusters )
    {
        bool mine = false;

        for( const MCond* c : cl->items )
            mine = mine || c->pad == pick;

        if( !mine )
            continue;

        double near_ = 3.0;

        for( const MCond* c : cl->items )
        {
            if( c->kind != MCond::VIA || c->anchors.empty() )
                continue;

            const double d = dist( c->anchors.front(), { pick->x, pick->y } );

            if( d < near_ )
            {
                near_ = d;
                out.at = c->anchors.front();
                out.via = true;
                out.viaSize = c->size;
                out.viaDrill = c->drill;
            }
        }
    }

    return out;
}

} // namespace


json PlanarOrderJson( const BOARD* aBoard, const json& aRequest )
{
    const std::string refA = aRequest.value( "a", std::string() ), refB = aRequest.value( "b", std::string() );

    if( refA.empty() || refB.empty() )
        return { { "error", "planar_order: a and b name the two parts the bus runs between." } };

    std::unique_ptr<MDoc> docp = AR::ReadModel( aBoard );
    const MDoc&           D = *docp;
    const MItem*          A = partOf( D, refA );
    const MItem*          B = partOf( D, refB );

    if( !A || !B )
        return { { "error", "planar_order: there is no " + ( !A ? refA : refB ) + " on the board." } };

    auto centreOf = []( const MItem& it )
    {
        Pt     c{ 0, 0 };
        double k = 0;

        for( const MPad& p : it.pads )
        {
            c = add( c, { p.x, p.y } );
            k++;
        }

        return k > 0 ? mul( c, 1 / k ) : c;
    };

    const Pt cA = centreOf( *A ), cB = centreOf( *B );
    const Pt u = unit( sub( cB, cA ) ), nrm = perp( u );
    json     notes = json::array();

    // ---- the nets
    std::set<std::string> poured;

    for( const MItem& it : D.items )
    {
        if( it.kind == MItem::ZONE && !it.zone.keepout && !it.zone.net.empty() )
            poured.insert( it.zone.net );
    }

    struct ROW
    {
        std::string asked, net;
        const MNet* mnet = nullptr;
        END         a, b;
        double      ta = 0, tb = 0;
        int         layer = -1;
        std::string fixed;
        int         unit = -1;
    };

    std::vector<ROW> rows;

    auto padsOn = []( const MItem& it, const MNet& n )
    {
        int k = 0;

        for( const MPad& p : it.pads )
            k += p.net == n.key || p.net == n.name ? 1 : 0;

        return k;
    };

    if( aRequest.contains( "nets" ) && aRequest["nets"].is_array() && !aRequest["nets"].empty() )
    {
        for( const json& j : aRequest["nets"] )
        {
            ROW r;
            r.asked = j.is_string() ? j.get<std::string>() : j.dump();
            r.mnet = netOf( D, r.asked );

            if( !r.mnet )
                return { { "error", "planar_order: there is no net " + r.asked + " on the board." } };

            if( !padsOn( *A, *r.mnet ) || !padsOn( *B, *r.mnet ) )
                return { { "error", "planar_order: " + r.asked + " has no pad on " + ( !padsOn( *A, *r.mnet ) ? refA : refB ) + "." } };

            r.net = r.mnet->key;
            rows.push_back( r );
        }
    }
    else
    {
        for( const auto& [key, net] : D.netlist.nets )
        {
            const int ka = padsOn( *A, net ), kb = padsOn( *B, net );

            if( !ka || !kb || ka > 3 || kb > 3 || poured.count( key ) || poured.count( net.name ) )
                continue;

            ROW r;
            r.asked = bare( key );
            r.net = key;
            r.mnet = &net;
            rows.push_back( r );
        }

        std::stable_sort( rows.begin(), rows.end(), []( const ROW& p, const ROW& q ) { return p.net < q.net; } );
    }

    if( rows.empty() )
        return { { "error", "planar_order: no signal net runs between " + refA + " and " + refB + "." } };

    auto measure = [&]( ROW& r )
    {
        r.ta = dot( sub( r.a.at, cA ), nrm );
        r.tb = dot( sub( r.b.at, cA ), nrm );
    };

    for( ROW& r : rows )
    {
        r.a = escapeOf( D, *r.mnet, *A, cB );
        r.b = escapeOf( D, *r.mnet, *B, cA );
        measure( r );
    }

    const double tol = 0.02;

    auto cross = [&]( const ROW& p, const ROW& q )
    {
        const double da = p.ta - q.ta, db = p.tb - q.tb;
        return std::abs( da ) > tol && std::abs( db ) > tol && ( da > 0 ) != ( db > 0 );
    };

    auto countCrossings = [&]()
    {
        int k = 0;

        for( size_t i = 0; i < rows.size(); i++ )
        {
            for( size_t j = i + 1; j < rows.size(); j++ )
                k += cross( rows[i], rows[j] ) ? 1 : 0;
        }

        return k;
    };

    auto rowOf = [&]( const std::string& aName ) -> int
    {
        const MNet* m = netOf( D, aName );

        for( size_t i = 0; m && i < rows.size(); i++ )
        {
            if( rows[i].mnet == m )
                return (int) i;
        }

        return -1;
    };

    const int before = countCrossings();

    // ---- swaps: within a group the nets may trade pads on that part; give the pads out in the other end's order
    json swaps = json::array(), assign = json::object();

    auto swapGroup = [&]( const std::string& aRef, const std::vector<int>& aMembers )
    {
        const bool atA = aRef == refA;

        if( aMembers.size() < 2 )
            return;

        std::vector<int> byHere = aMembers, byThere = aMembers;
        auto here = [&]( int i ) { return atA ? rows[i].ta : rows[i].tb; };
        auto there = [&]( int i ) { return atA ? rows[i].tb : rows[i].ta; };
        // ties (pads in one column) keep the deeper pad for the net that is deeper at the other end
        auto depthHere = [&]( int i ) { return dot( sub( atA ? rows[i].a.at : rows[i].b.at, atA ? cA : cB ), u ); };
        auto depthThere = [&]( int i ) { return -dot( sub( atA ? rows[i].b.at : rows[i].a.at, atA ? cB : cA ), u ); };

        std::stable_sort( byHere.begin(), byHere.end(), [&]( int p, int q )
        {
            return std::abs( here( p ) - here( q ) ) > tol ? here( p ) < here( q ) : depthHere( p ) < depthHere( q );
        } );
        std::stable_sort( byThere.begin(), byThere.end(), [&]( int p, int q )
        {
            return std::abs( there( p ) - there( q ) ) > tol ? there( p ) < there( q ) : depthThere( p ) < depthThere( q );
        } );

        std::vector<END> seats;

        for( int i : byHere )
            seats.push_back( atA ? rows[i].a : rows[i].b );

        for( size_t k = 0; k < byThere.size(); k++ )
        {
            ROW& r = rows[byThere[k]];
            END& mine = atA ? r.a : r.b;

            if( mine.pad != seats[k].pad )
            {
                swaps.push_back( { { "part", aRef }, { "net", bare( r.net ) }, { "from", mine.pad }, { "to", seats[k].pad } } );
                assign[aRef][seats[k].pad] = bare( r.net );
            }

            mine = seats[k];
            measure( r );
        }
    };

    if( aRequest.contains( "swap" ) && aRequest["swap"].is_object() )
    {
        for( auto& [ref, groups] : aRequest["swap"].items() )
        {
            if( ref != refA && ref != refB )
                return { { "error", "planar_order: swap groups belong to " + refA + " or " + refB + ", not " + ref + "." } };

            if( !groups.is_array() )
                continue;

            for( const json& g : groups )
            {
                std::vector<int> members;

                for( const json& nm : g )
                {
                    const int i = nm.is_string() ? rowOf( nm.get<std::string>() ) : -1;

                    if( i < 0 )
                        return { { "error", "planar_order: swap group net " + nm.dump() + " is not one of the nets between the two parts." } };

                    members.push_back( i );
                }

                swapGroup( ref, members );
            }
        }
    }
    else if( aRequest.contains( "swap" ) && aRequest["swap"].is_string() && aRequest["swap"] == "field" )
    {
        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            const std::string ref = str( fp->GetReference() );

            if( ref != refA && ref != refB )
                continue;

            for( const SWAP_GROUP& g : SwapGroupsOf( fp ) )
            {
                std::vector<int> members;

                for( size_t i = 0; i < rows.size(); i++ )
                {
                    const END& e = ref == refA ? rows[i].a : rows[i].b;

                    if( has( g.pins, e.pad ) )
                        members.push_back( (int) i );
                }

                swapGroup( ref, members );
            }
        }
    }

    const int after = countCrossings();

    // ---- a layer for every net: no two on a layer cross
    std::vector<std::string> layers;

    if( aRequest.contains( "layers" ) && aRequest["layers"].is_array() )
    {
        for( const json& l : aRequest["layers"] )
        {
            const std::string name = l.is_string() ? l.get<std::string>() : l.dump();

            if( !has( D.copper, name ) )
                return { { "error", "planar_order: " + name + " is not a copper layer of this board." } };

            layers.push_back( name );
        }
    }
    else
    {
        // the signal layers: not the ones a pour of a supply covers
        std::set<std::string> planes;

        for( const MItem& it : D.items )
        {
            if( it.kind == MItem::ZONE && !it.zone.keepout && !it.zone.net.empty() && !it.zone.teardrop )
            {
                for( const std::string& l : it.zone.layers )
                    planes.insert( l );
            }
        }

        for( const std::string& l : D.copper )
        {
            const std::string* type = D.layerType.get( l );

            if( ( type && *type == "power" ) || planes.count( l ) )
                continue;

            layers.push_back( l );
        }

        if( layers.empty() )
            layers = D.copper;

        notes.push_back( "layers was not given: the copper layers without a pour were taken as the signal layers." );
    }

    if( aRequest.contains( "fixed" ) && aRequest["fixed"].is_object() )
    {
        for( auto& [nm, l] : aRequest["fixed"].items() )
        {
            const int i = rowOf( nm );

            if( i < 0 || !l.is_string() || !has( layers, l.get<std::string>() ) )
                return { { "error", "planar_order: fixed gives a net of the bus one of the layers (" + nm + ")." } };

            rows[i].fixed = l.get<std::string>();
        }
    }

    // units: the nets that must share a layer, else each on its own
    std::vector<std::vector<int>> units;

    if( aRequest.contains( "together" ) && aRequest["together"].is_array() )
    {
        for( const json& g : aRequest["together"] )
        {
            std::vector<int> members;

            for( const json& nm : g )
            {
                const int i = nm.is_string() ? rowOf( nm.get<std::string>() ) : -1;

                if( i < 0 )
                    return { { "error", "planar_order: together names nets of the bus (" + nm.dump() + " is not one)." } };

                if( rows[i].unit < 0 )
                {
                    rows[i].unit = (int) units.size();
                    members.push_back( i );
                }
            }

            if( !members.empty() )
                units.push_back( members );
        }
    }

    // the two halves of a differential pair share a layer, said or not
    for( size_t i = 0; i < rows.size(); i++ )
    {
        if( rows[i].unit >= 0 )
            continue;

        const std::string nm = bare( rows[i].net );
        std::string       mate;

        for( const auto& [x, y] : std::vector<std::pair<std::string, std::string>>{ { "_P", "_N" }, { "_p", "_n" }, { "+", "-" }, { "P", "N" } } )
        {
            if( nm.size() > x.size() && nm.compare( nm.size() - x.size(), x.size(), x ) == 0 )
            {
                mate = nm.substr( 0, nm.size() - x.size() ) + y;
                break;
            }
        }

        const int k = mate.empty() ? -1 : rowOf( mate );

        if( k >= 0 && k != (int) i && rows[k].unit < 0 )
        {
            rows[i].unit = rows[k].unit = (int) units.size();
            units.push_back( { (int) i, k } );
        }
    }

    for( size_t i = 0; i < rows.size(); i++ )
    {
        if( rows[i].unit < 0 )
        {
            rows[i].unit = (int) units.size();
            units.push_back( { (int) i } );
        }
    }

    // ---- the streets of a grid array: on one layer only so many nets leave it side by side
    //
    // A net leaves on one of the two streets beside its via row, and a street holds only so many tracks.  So of the
    // nets of a layer, those in any run of k via rows must number no more than (k + 1) streets' worth.
    struct STREETS
    {
        bool   grid = false;
        double pitch = 0;
        int    tracks = 1;
        Pt     across{ 0, 1 };   ///< across the way out, in the part's own frame
    };

    // what the streets are measured with: the bus's own track (the narrowest net class width, or "width"), its
    // clearance (or "clearance") and the fan-out vias that are really there, not the board's default via
    auto streetsOf = [&]( const std::string& aRef, bool aAtA ) -> STREETS
    {
        STREETS st;
        double  busW = 0, busClr = 0, viaD = 0, viaDr = 0;

        for( const ROW& r : rows )
        {
            const double nw = netWidth( D, r.net );
            const END&   e = aAtA ? r.a : r.b;

            busW = busW > 0 ? std::min( busW, nw ) : nw;
            busClr = std::max( busClr, D.settings.netClearance( r.net ) );

            if( e.via && e.viaSize > 0 )
            {
                viaD = viaD > 0 ? std::max( viaD, e.viaSize ) : e.viaSize;
                viaDr = std::max( viaDr, e.viaDrill );
            }
        }

        if( aRequest.contains( "width" ) && aRequest["width"].is_number() )
            busW = aRequest["width"].get<double>();

        if( aRequest.contains( "clearance" ) && aRequest["clearance"].is_number() )
            busClr = aRequest["clearance"].get<double>();

        if( viaD <= 0 )
        {
            viaD = D.settings.viaDiameter;
            viaDr = D.settings.viaDrill;
        }

        for( const FOOTPRINT* fp : BgaFootprints( aBoard ) )
        {
            if( str( fp->GetReference() ) != aRef )
                continue;

            BGA_GRID g;
            BgaGrid( fp, g );

            const Pt     ax = unit( sub( cB, cA ) );
            const double rot = fp->GetOrientation().AsRadians();
            // the pitch across the bundle, in the part's own frame
            const double along = std::abs( ax[0] * std::cos( rot ) - ax[1] * std::sin( rot ) );
            const double w = busW > 0 ? busW : D.settings.trackWidth, clr = std::max( busClr, D.settings.minClearance );
            const double block = std::max( viaD / 2 + clr, D.settings.hasHoleClearance ? viaDr / 2 + D.settings.holeClearance : 0.0 );

            st.pitch = along > 0.7071 ? g.pitchY : g.pitchX;
            st.across = along > 0.7071 ? Pt{ std::sin( rot ), std::cos( rot ) } : Pt{ std::cos( rot ), -std::sin( rot ) };
            st.grid = st.pitch > 0;
            st.tracks = st.grid ? std::max( 0, (int) std::floor( ( st.pitch - 2 * block - w ) / ( w + clr ) + 1e-6 ) + 1 ) : 1;
        }

        return st;
    };

    const STREETS stA = streetsOf( refA, true ), stB = streetsOf( refB, false );

    auto overfull = [&]( const std::vector<int>& aNets, const STREETS& st, bool aAtA ) -> std::string
    {
        if( !st.grid )
            return std::string();

        std::vector<int> idx;

        for( int i : aNets )
        {
            const END& e = aAtA ? rows[i].a : rows[i].b;

            if( e.via )
                idx.push_back( (int) std::lround( dot( e.at, st.across ) / ( st.pitch / 2 ) ) );   // in half pitches
        }

        std::sort( idx.begin(), idx.end() );

        for( size_t i = 0; i < idx.size(); i++ )
        {
            for( size_t j = i; j < idx.size(); j++ )
            {
                if( (int) ( j - i + 1 ) > ( ( idx[j] - idx[i] ) / 2 + 2 ) * st.tracks )
                {
                    return "no street left out of " + ( aAtA ? refA : refB ) + " (" + std::to_string( j - i + 1 ) + " nets in " + std::to_string( ( idx[j] - idx[i] ) / 2 + 1 )
                           + " via row(s), " + std::to_string( st.tracks ) + " track(s) a street)";
                }
            }
        }

        return std::string();
    };

    auto unitKey = [&]( const std::vector<int>& m )
    {
        double t = std::numeric_limits<double>::infinity();

        for( int i : m )
            t = std::min( t, rows[i].ta );

        return t;
    };

    // the biggest groups first (they are the hardest to seat), then across the bundle
    std::stable_sort( units.begin(), units.end(), [&]( const std::vector<int>& p, const std::vector<int>& q )
    {
        return p.size() != q.size() ? p.size() > q.size() : unitKey( p ) < unitKey( q );
    } );

    const int                     cap = aRequest.value( "max_per_layer", 0 );
    std::vector<std::vector<int>> onLayer( layers.size() );
    json                          unplaced = json::array();

    for( const std::vector<int>& m : units )
    {
        std::string want;
        int         inside = 0;

        for( int i : m )
        {
            if( !rows[i].fixed.empty() )
                want = rows[i].fixed;
        }

        for( size_t i = 0; i < m.size(); i++ )
        {
            for( size_t j = i + 1; j < m.size(); j++ )
                inside += cross( rows[m[i]], rows[m[j]] ) ? 1 : 0;
        }

        int  seat = -1;
        json why = json::object();

        for( size_t l = 0; l < layers.size() && seat < 0; l++ )
        {
            if( !want.empty() && layers[l] != want )
                continue;

            json crossed = json::array();

            for( int i : m )
            {
                for( int o : onLayer[l] )
                {
                    if( cross( rows[i], rows[o] ) )
                        crossed.push_back( bare( rows[i].net ) + " x " + bare( rows[o].net ) );
                }
            }

            if( cap > 0 && (int) ( onLayer[l].size() + m.size() ) > cap )
                crossed.push_back( "full (" + std::to_string( cap ) + " nets)" );

            if( crossed.empty() )
            {
                std::vector<int> all = onLayer[l];
                all.insert( all.end(), m.begin(), m.end() );

                for( const std::string& full : { overfull( all, stA, true ), overfull( all, stB, false ) } )
                {
                    if( !full.empty() )
                        crossed.push_back( full );
                }
            }

            if( crossed.empty() )
                seat = (int) l;
            else
                why[layers[l]] = crossed;
        }

        if( inside > 0 )
        {
            json names = json::array();

            for( int i : m )
                names.push_back( bare( rows[i].net ) );

            notes.push_back( "the nets asked to share a layer cross each other " + std::to_string( inside )
                             + " time(s) as their pads stand (" + names.dump() + "): swap pins, or split them." );
        }

        if( seat < 0 )
        {
            for( int i : m )
                unplaced.push_back( { { "net", bare( rows[i].net ) }, { "crosses", why } } );

            continue;
        }

        for( int i : m )
        {
            rows[i].layer = seat;
            onLayer[seat].push_back( i );
        }
    }

    json layerRows = json::array();

    for( size_t l = 0; l < layers.size(); l++ )
    {
        std::vector<int>& m = onLayer[l];
        std::stable_sort( m.begin(), m.end(), [&]( int p, int q )
        {
            return std::abs( rows[p].ta - rows[q].ta ) > tol ? rows[p].ta < rows[q].ta : rows[p].tb < rows[q].tb;
        } );

        json names = json::array();

        for( int i : m )
            names.push_back( bare( rows[i].net ) );

        layerRows.push_back( { { "layer", layers[l] }, { "nets", names } } );
    }

    json nets = json::array();

    for( const ROW& r : rows )
    {
        auto endJson = []( const END& e, double t )
        {
            return json{ { "pad", e.pad }, { "at", pj( e.at ) }, { "via", e.via }, { "across_mm", r4( t ) } };
        };

        json j = { { "net", bare( r.net ) }, { "a", endJson( r.a, r.ta ) }, { "b", endJson( r.b, r.tb ) } };

        if( r.layer >= 0 )
            j["layer"] = layers[r.layer];

        nets.push_back( j );
    }

    return { { "a", refA }, { "b", refB }, { "axis", { { "from", pj( cA ) }, { "to", pj( cB ) } } }, { "nets", nets },
             { "crossings_before", before }, { "crossings_after", after }, { "swaps", swaps }, { "assign", assign },
             { "layers", layerRows }, { "unplaced", unplaced }, { "notes", notes },
             { "note", "layers[].nets is each layer's lane order, left to right walking from a to b: hand it to lanes as it is. "
                       "swaps change nothing until they are carried to the schematic (assign is the pin map for it)." } };
}


// ================================================================= the streets of a grid array

json BgaStreetsJson( const BOARD* aBoard, const json& aRequest )
{
    const std::string ref = aRequest.value( "ref", std::string() );
    const FOOTPRINT*  fp = nullptr;

    for( const FOOTPRINT* f : aBoard->Footprints() )
    {
        if( str( f->GetReference() ) == ref )
            fp = f;
    }

    if( !fp )
        return { { "error", "bga_streets: there is no " + ( ref.empty() ? std::string( "ref" ) : ref ) + " on the board." } };

    BGA_GRID grid;

    if( !BgaGrid( fp, grid ) )
        return { { "error", "bga_streets: " + ref + " is not a grid array (its pads do not stand on a ball grid)." } };

    std::unique_ptr<MDoc> docp = AR::ReadModel( aBoard );
    const MDoc&           D = *docp;
    const MItem*          part = partOf( D, ref );

    if( !part )
        return { { "error", "bga_streets: " + ref + " could not be read." } };

    // ---- the part's own frame: balls on columns and rows
    const double IU = pcbIUScale.IU_PER_MM;
    const Pt     origin{ fp->GetPosition().x / IU, fp->GetPosition().y / IU };
    const double ang = fp->GetOrientation().AsRadians();
    // KiCad turns counter-clockwise with y down: local (x, y) -> board
    const Pt     ex{ std::cos( ang ), -std::sin( ang ) }, ey{ std::sin( ang ), std::cos( ang ) };
    auto toLocal = [&]( const Pt& p ) { const Pt d = sub( p, origin ); return Pt{ dot( d, ex ), dot( d, ey ) }; };
    auto toBoard = [&]( const Pt& p ) { return add( origin, add( mul( ex, p[0] ), mul( ey, p[1] ) ) ); };

    double lx0 = 1e300, ly0 = 1e300, lx1 = -1e300, ly1 = -1e300, ballR = 0;

    for( const MPad& p : part->pads )
    {
        if( p.type != "smd" || p.number.empty() )
            continue;

        const Pt q = toLocal( { p.x, p.y } );
        lx0 = std::min( lx0, q[0] );
        ly0 = std::min( ly0, q[1] );
        lx1 = std::max( lx1, q[0] );
        ly1 = std::max( ly1, q[1] );
        ballR = std::max( ballR, std::min( p.w, p.h ) / 2 );
    }

    const double px = grid.pitchX, py = grid.pitchY;
    const Box    lbox{ lx0 - px, ly0 - py, lx1 + px, ly1 + py };   // the field with one pitch of margin

    auto inField = [&]( const Pt& aBoardPt, double aMargin )
    {
        const Pt q = toLocal( aBoardPt );
        return q[0] >= lbox[0] - aMargin && q[0] <= lbox[2] + aMargin && q[1] >= lbox[1] - aMargin && q[1] <= lbox[3] + aMargin;
    };

    std::vector<std::string> layers;

    if( aRequest.contains( "layers" ) && aRequest["layers"].is_array() )
    {
        for( const json& l : aRequest["layers"] )
        {
            if( l.is_string() && has( D.copper, l.get<std::string>() ) )
                layers.push_back( l.get<std::string>() );
        }
    }

    if( layers.empty() )
        layers = D.copper;

    const std::string firstNet = [&]()
    {
        for( const MPad& p : part->pads )
        {
            if( !p.net.empty() )
                return p.net;
        }

        return std::string();
    }();

    const double width = aRequest.contains( "width" ) && aRequest["width"].is_number() ? aRequest["width"].get<double>()
                                                                                         : netWidth( D, firstNet );
    const double clr = aRequest.contains( "clearance" ) && aRequest["clearance"].is_number()
                               ? aRequest["clearance"].get<double>()
                               : std::max( D.settings.netClearance( firstNet ), D.settings.minClearance );

    const double holeClr = D.settings.hasHoleClearance ? D.settings.holeClearance : 0;

    // ---- the candidate lines: along the part's x at every ball row and between rows, and the same along y
    struct LINE
    {
        std::string id, along, between;
        Pt          a{}, b{};
    };

    std::vector<LINE> lines;
    const int         nx = grid.cols, ny = grid.rows;

    for( int k = -1; k <= 2 * ( ny - 1 ) + 1; k++ )
    {
        const double y = ly0 + k * py / 2;
        LINE         l;
        l.id = ref + ".x" + std::to_string( k + 1 );
        l.along = "x";
        l.between = ( k % 2 == 0 ) ? "vias" : "balls";   // a ball row lies between two rows of dogbone vias
        l.a = toBoard( { lbox[0], y } );
        l.b = toBoard( { lbox[2], y } );
        lines.push_back( l );
    }

    for( int k = -1; k <= 2 * ( nx - 1 ) + 1; k++ )
    {
        const double x = lx0 + k * px / 2;
        LINE         l;
        l.id = ref + ".y" + std::to_string( k + 1 );
        l.along = "y";
        l.between = ( k % 2 == 0 ) ? "vias" : "balls";
        l.a = toBoard( { x, lbox[1] } );
        l.b = toBoard( { x, lbox[3] } );
        lines.push_back( l );
    }

    // ---- per layer: what stands in the field
    struct ON_LAYER
    {
        std::vector<const MCond*> fixed;    ///< pads, vias and tracks that cross the streets
        std::vector<const MCond*> tracks;
    };

    std::map<std::string, ON_LAYER> field;

    for( const MCond& c : D.netlist.conductors )
    {
        if( c.kind == MCond::ZONE || !c.shape )
            continue;

        bool near_ = false;

        for( const Pt& p : c.anchors )
            near_ = near_ || inField( p, 0.5 );

        if( !near_ )
            continue;

        for( const std::string& l : c.layers )
        {
            if( !has( layers, l ) )
                continue;

            if( c.kind == MCond::SEGMENT || c.kind == MCond::ARC )
                field[l].tracks.push_back( &c );
            else
                field[l].fixed.push_back( &c );
        }
    }

    // ---- pours: which supply balls the copper of their net reaches on each layer, by flood on a fine raster
    const bool wantPours = !( aRequest.contains( "pours" ) && aRequest["pours"] == false );
    const double cell = 0.05;
    const int    W = std::max( 1, (int) std::ceil( ( lbox[2] - lbox[0] ) / cell ) ), H = std::max( 1, (int) std::ceil( ( lbox[3] - lbox[1] ) / cell ) );
    const bool   rasterOk = (long long) W * H <= 4000000;
    auto cellAt = [&]( int ix, int iy ) { return toBoard( { lbox[0] + ( ix + 0.5 ) * cell, lbox[1] + ( iy + 0.5 ) * cell } ); };

    struct POUR
    {
        std::string       net, layer;
        const AR::MZone*  zone = nullptr;
        std::vector<char> blocked;          ///< by the copper of other nets, grown by the pour's clearance and half its neck
        double            grow = 0;
    };

    struct SUPPLY
    {
        const MPad* pad = nullptr;
        Pt          at{};
        bool        via = false;
        double      r = 0;
        std::vector<std::string> layersOfCopper;
    };

    std::vector<POUR>   pours;
    std::vector<SUPPLY> supplies;

    auto stampInto = [&]( std::vector<char>& map, const Shape& s, double grow )
    {
        const Box bb = AR::shapeBBox( s );
        // the shape's box in the part's frame (its corners turned)
        double    x0 = 1e300, y0 = 1e300, x1 = -1e300, y1 = -1e300;

        for( const Pt& c : { Pt{ bb[0], bb[1] }, Pt{ bb[2], bb[1] }, Pt{ bb[0], bb[3] }, Pt{ bb[2], bb[3] } } )
        {
            const Pt q = toLocal( c );
            x0 = std::min( x0, q[0] );
            y0 = std::min( y0, q[1] );
            x1 = std::max( x1, q[0] );
            y1 = std::max( y1, q[1] );
        }

        const int ix0 = std::max( 0, (int) std::floor( ( x0 - grow - lbox[0] ) / cell ) ), ix1 = std::min( W - 1, (int) std::ceil( ( x1 + grow - lbox[0] ) / cell ) );
        const int iy0 = std::max( 0, (int) std::floor( ( y0 - grow - lbox[1] ) / cell ) ), iy1 = std::min( H - 1, (int) std::ceil( ( y1 + grow - lbox[1] ) / cell ) );

        for( int iy = iy0; iy <= iy1; iy++ )
        {
            for( int ix = ix0; ix <= ix1; ix++ )
            {
                const Pt p = cellAt( ix, iy );

                if( !map[(size_t) iy * W + ix] && AR::pointGap( s, p[0], p[1] ) <= grow )
                    map[(size_t) iy * W + ix] = 1;
            }
        }
    };

    if( wantPours && rasterOk )
    {
        const Pt mid = toBoard( { ( lbox[0] + lbox[2] ) / 2, ( lbox[1] + lbox[3] ) / 2 } );

        for( const MItem& it : D.items )
        {
            if( it.kind != MItem::ZONE || it.zone.keepout || it.zone.teardrop || it.zone.net.empty() || it.zone.polygons.empty() )
                continue;

            if( !AR::pointInPoly( it.zone.polygons.front(), mid[0], mid[1] ) )
                continue;

            for( const std::string& l : it.zone.layers )
            {
                if( !has( layers, l ) )
                    continue;

                bool dup = false;

                for( const POUR& p : pours )
                    dup = dup || ( p.net == it.zone.net && p.layer == l );

                if( dup )
                    continue;

                POUR p;
                p.net = it.zone.net;
                p.layer = l;
                p.zone = &it.zone;
                const double zc = std::max( it.zone.hasConnectClearance ? it.zone.connectClearance : 0.0,
                                            std::max( D.settings.netClearance( p.net ), D.settings.minClearance ) );
                p.grow = zc + ( it.zone.hasMinThickness ? it.zone.minThickness : 0.25 ) / 2;
                p.blocked.assign( (size_t) W * H, 0 );

                for( const MCond* c : field[l].fixed )
                {
                    if( c->net != p.net )
                        stampInto( p.blocked, *c->shape, p.grow );
                }

                for( const MCond* c : field[l].tracks )
                {
                    if( c->net != p.net )
                        stampInto( p.blocked, *c->shape, p.grow );
                }

                pours.push_back( std::move( p ) );
            }
        }

        for( const MPad& p : part->pads )
        {
            bool mine = false;

            for( const POUR& q : pours )
                mine = mine || q.net == p.net;

            if( !mine || p.number.empty() )
                continue;

            SUPPLY s;
            s.pad = &p;
            s.at = { p.x, p.y };
            s.r = std::min( p.w, p.h ) / 2;
            s.layersOfCopper = p.layers;

            // its dogbone via, if it has one
            for( const MCond& c : D.netlist.conductors )
            {
                if( c.kind == MCond::VIA && c.net == p.net && !c.anchors.empty() && dist( c.anchors.front(), s.at ) < std::max( px, py ) * 0.9 )
                {
                    s.at = c.anchors.front();
                    s.via = true;
                    s.r = c.size / 2;
                    s.layersOfCopper = c.layers;
                    break;
                }
            }

            supplies.push_back( s );
        }
    }

    /// Which supplies the pour reaches, with some extra cells blocked (a track laid along a street).
    auto fedBy = [&]( const POUR& p, const std::vector<char>* aExtra ) -> std::vector<char>
    {
        std::vector<char> seen( (size_t) W * H, 0 );
        std::vector<int>  stack;
        auto free = [&]( int ix, int iy )
        {
            const size_t k = (size_t) iy * W + ix;
            return !p.blocked[k] && !( aExtra && ( *aExtra )[k] );
        };
        auto seed = [&]( int ix, int iy )
        {
            const size_t k = (size_t) iy * W + ix;

            if( seen[k] || !free( ix, iy ) )
                return;

            const Pt q = cellAt( ix, iy );

            if( !AR::pointInPoly( p.zone->polygons.front(), q[0], q[1] ) )
                return;

            seen[k] = 1;
            stack.push_back( (int) k );
        };

        for( int ix = 0; ix < W; ix++ )
        {
            seed( ix, 0 );
            seed( ix, H - 1 );
        }

        for( int iy = 0; iy < H; iy++ )
        {
            seed( 0, iy );
            seed( W - 1, iy );
        }

        while( !stack.empty() )
        {
            const int k = stack.back();
            stack.pop_back();
            const int ix = k % W, iy = k / W;

            for( int d = 0; d < 4; d++ )
            {
                const int jx = ix + ( d == 0 ) - ( d == 1 ), jy = iy + ( d == 2 ) - ( d == 3 );

                if( jx < 0 || jy < 0 || jx >= W || jy >= H )
                    continue;

                const size_t j = (size_t) jy * W + jx;

                if( seen[j] || !free( jx, jy ) )
                    continue;

                seen[j] = 1;
                stack.push_back( (int) j );
            }
        }

        std::vector<char> fed( supplies.size(), 0 );

        for( size_t i = 0; i < supplies.size(); i++ )
        {
            const SUPPLY& s = supplies[i];

            if( s.pad->net != p.net || !( has( s.layersOfCopper, p.layer ) || has( s.layersOfCopper, "*.Cu" ) ) )
                continue;

            const Pt  q = toLocal( s.at );
            const int cx = (int) std::floor( ( q[0] - lbox[0] ) / cell ), cy = (int) std::floor( ( q[1] - lbox[1] ) / cell );
            const int reach = (int) std::ceil( ( s.r + cell ) / cell );

            for( int iy = std::max( 0, cy - reach ); iy <= std::min( H - 1, cy + reach ) && !fed[i]; iy++ )
            {
                for( int ix = std::max( 0, cx - reach ); ix <= std::min( W - 1, cx + reach ); ix++ )
                {
                    if( !seen[(size_t) iy * W + ix] )
                        continue;

                    const Pt c = cellAt( ix, iy );

                    if( dist( c, s.at ) <= s.r + cell )
                    {
                        fed[i] = 1;
                        break;
                    }
                }
            }
        }

        return fed;
    };

    std::vector<std::vector<char>> fedNow( pours.size() );

    for( size_t i = 0; i < pours.size(); i++ )
        fedNow[i] = fedBy( pours[i], nullptr );

    // ---- measure every line on every layer
    json streets = json::array();

    for( const LINE& ln : lines )
    {
        json         per = json::object();
        const Shape  line = Shape::Seg( ln.a, ln.b, 0 );
        const Pt     dir = unit( sub( ln.b, ln.a ) );

        for( const std::string& l : layers )
        {
            const ON_LAYER& f = field[l];
            double          half = std::min( px, py );   // never wider than a pitch
            json            used = json::array();
            std::set<std::string> usedNets;

            for( const MCond* c : f.fixed )
            {
                half = std::min( half, AR::shapeGap( line, *c->shape ) );

                // its hole may ask for more than its copper does: count the difference as copper
                if( holeClr > clr && c->kind == MCond::VIA && c->drill > 0 && !c->anchors.empty() )
                {
                    const Shape hole = Shape::Circle( c->anchors.front()[0], c->anchors.front()[1], c->drill / 2 );
                    half = std::min( half, AR::shapeGap( line, hole ) - ( holeClr - clr ) );
                }
            }

            half = std::max( half, 0.0 );

            for( const MCond* c : f.tracks )
            {
                bool along = false;

                if( c->kind == MCond::SEGMENT && c->anchors.size() >= 2 )
                {
                    const Pt     t = sub( c->anchors[1], c->anchors[0] );
                    const double len = std::sqrt( dot( t, t ) );
                    const double sine = len > 1e-9 ? std::abs( t[0] * dir[1] - t[1] * dir[0] ) / len : 1;
                    along = sine < 0.17 && len > std::min( px, py ) * 0.75;
                }

                const double gap = AR::shapeGap( line, *c->shape );

                if( along )
                {
                    if( gap < std::min( px, py ) / 2 - c->width / 2 && inField( c->anchors[0], 0 ) && inField( c->anchors[1], 0 ) )
                        usedNets.insert( bare( c->net ) );
                }
                else
                {
                    half = std::min( half, gap );
                }
            }

            for( const std::string& nm : usedNets )
                used.push_back( nm );

            const double gap = 2 * half;
            const int    tracks = gap > clr ? (int) std::floor( ( gap - clr + 1e-9 ) / ( width + clr ) ) : 0;

            if( tracks <= 0 && used.empty() )
                continue;

            json j = { { "gap_mm", r4( gap ) }, { "tracks", tracks }, { "used", used }, { "free", std::max( 0, tracks - (int) used.size() ) } };

            // what a track here would cut off from its pour
            json reserved = json::array();

            for( size_t pi = 0; pi < pours.size(); pi++ )
            {
                const POUR& p = pours[pi];

                if( p.layer != l )
                    continue;

                bool any = false;

                for( size_t s = 0; s < supplies.size(); s++ )
                    any = any || fedNow[pi][s];

                if( !any )
                    continue;

                std::vector<char> extra( (size_t) W * H, 0 );
                stampInto( extra, Shape::Seg( ln.a, ln.b, width / 2 ), p.grow );
                const std::vector<char> fed = fedBy( p, &extra );

                for( size_t s = 0; s < supplies.size(); s++ )
                {
                    if( fedNow[pi][s] && !fed[s] )
                        reserved.push_back( bare( p.net ) + " " + ref + "." + supplies[s].pad->number );
                }
            }

            if( !reserved.empty() )
                j["reserved"] = reserved;

            per[l] = j;
        }

        if( per.empty() )
            continue;

        streets.push_back( { { "id", ln.id }, { "along", ln.along }, { "between", ln.between }, { "from", pj( ln.a ) }, { "to", pj( ln.b ) },
                             { "layers", per } } );
    }

    json sup = json::array();
    int  islands = 0;

    for( size_t s = 0; s < supplies.size(); s++ )
    {
        json per = json::object();
        bool anyFed = false, anyPour = false;

        for( size_t pi = 0; pi < pours.size(); pi++ )
        {
            const POUR& p = pours[pi];

            if( p.net != supplies[s].pad->net || !( has( supplies[s].layersOfCopper, p.layer ) || has( supplies[s].layersOfCopper, "*.Cu" ) ) )
                continue;

            anyPour = true;
            anyFed = anyFed || fedNow[pi][s];
            per[p.layer] = fedNow[pi][s] ? "fed" : "island";
        }

        json j = { { "pad", supplies[s].pad->number }, { "net", bare( supplies[s].pad->net ) }, { "at", pj( supplies[s].at ) },
                   { "via", supplies[s].via }, { "layers", per } };

        if( !anyFed )
        {
            islands++;
            j["island"] = true;
            j["why"] = !supplies[s].via && !anyPour ? "no via: the ball is not fanned out to a layer with its pour"
                                                    : "the pour cannot pass between the copper round it: link it with a track";
        }

        sup.push_back( j );
    }

    const Pt c0 = toBoard( { lbox[0], lbox[1] } ), c1 = toBoard( { lbox[2], lbox[3] } );
    json     notes = json::array();

    if( wantPours && !rasterOk )
        notes.push_back( "the part is too large for the pour check; ask per layer with layers." );

    if( islands > 0 )
        notes.push_back( std::to_string( islands ) + " supply ball(s) have no pour reaching them as the board stands: see supplies[].island." );

    return { { "ref", ref },
             { "grid", { { "pitch_x", grid.pitchX }, { "pitch_y", grid.pitchY }, { "cols", grid.cols }, { "rows", grid.rows } } },
             { "box", json::array( { r4( std::min( c0[0], c1[0] ) ), r4( std::min( c0[1], c1[1] ) ), r4( std::max( c0[0], c1[0] ) ), r4( std::max( c0[1], c1[1] ) ) } ) },
             { "track_width_mm", width }, { "clearance_mm", clr }, { "streets", streets }, { "supplies", sup }, { "notes", notes },
             { "note", "A street is a straight channel across the part. tracks is how many tracks of track_width_mm fit side by side at "
                       "clearance_mm; used are the nets already running in it; reserved names the supply balls whose pour would be cut "
                       "off by a track there (leave it free on that layer, or link the ball with a track afterwards)." } };
}


// ================================================================= what a fill left unconnected

json PourIslandsJson( const BOARD* aBoard, const json& aRequest )
{
    BOARD*       board = const_cast<BOARD*>( aBoard );
    const double IU = pcbIUScale.IU_PER_MM;

    board->BuildConnectivity();

    std::shared_ptr<CONNECTIVITY_DATA>    conn = board->GetConnectivity();
    std::shared_ptr<CN_CONNECTIVITY_ALGO> algo = conn ? conn->GetConnectivityAlgo() : nullptr;

    if( !algo )
        return { { "error", "pour_islands: the board has no connectivity." } };

    std::set<std::string> want;

    if( aRequest.contains( "nets" ) && aRequest["nets"].is_array() )
    {
        for( const json& j : aRequest["nets"] )
        {
            if( j.is_string() )
                want.insert( bare( j.get<std::string>() ) );
        }
    }

    // the nets with a pour, and whether the pours are filled at all
    std::map<int, std::vector<ZONE*>> zonesOf;
    bool                              anyFilled = false, anyZone = false;

    for( ZONE* z : board->Zones() )
    {
        if( z->GetIsRuleArea() || z->IsTeardropArea() || z->GetNetCode() <= 0 )
            continue;

        anyZone = true;
        anyFilled = anyFilled || z->IsFilled();
        zonesOf[z->GetNetCode()].push_back( z );
    }

    if( !anyZone )
        return { { "filled", false }, { "nets", json::array() }, { "islands", 0 }, { "notes", json::array( { "The board has no pours." } ) } };

    std::unique_ptr<MDoc>              docp = AR::ReadModel( aBoard );
    const MDoc&                        D = *docp;
    std::map<std::string, LAYER_RULES> rules;

    auto rulesOf = [&]( const std::string& aLayer ) -> LAYER_RULES&
    {
        auto it = rules.find( aLayer );

        if( it == rules.end() )
        {
            it = rules.emplace( aLayer, LAYER_RULES() ).first;
            readLayer( D, aLayer, it->second );
        }

        return it->second;
    };

    auto mmPt = [&]( const VECTOR2I& p ) { return Pt{ p.x / IU, p.y / IU }; };
    json nets = json::array();
    int  total = 0;

    for( const auto& [code, zones] : zonesOf )
    {
        NETINFO_ITEM* ni = board->FindNet( code );

        if( !ni )
            continue;

        const std::string name = str( ni->GetNetname() );

        if( !want.empty() && !want.count( bare( name ) ) )
            continue;

        const CN_CONNECTIVITY_ALGO::CLUSTERS clusters = algo->SearchClusters( CN_CONNECTIVITY_ALGO::CSM_CONNECTIVITY_CHECK, false, zones.front() );

        if( clusters.size() < 2 )
            continue;

        // the main body: the island with the most filled copper, else the most items
        auto weight = [&]( const std::shared_ptr<CN_CLUSTER>& c )
        {
            double area = 0;

            for( CN_ITEM* it : *c )
            {
                if( !it->Valid() || !it->Parent() || it->Parent()->Type() != PCB_ZONE_T )
                    continue;

                if( CN_ZONE_LAYER* zl = dynamic_cast<CN_ZONE_LAYER*>( it ) )
                {
                    ZONE*                           z = static_cast<ZONE*>( it->Parent() );
                    std::shared_ptr<SHAPE_POLY_SET> fill = z->GetFilledPolysList( zl->GetLayer() );

                    if( fill && zl->SubpolyIndex() < fill->OutlineCount() )
                        area += std::abs( fill->Outline( zl->SubpolyIndex() ).Area() ) / ( IU * IU );
                }
            }

            return area * 1000 + c->Size();
        };

        size_t main = 0;

        for( size_t i = 1; i < clusters.size(); i++ )
        {
            if( weight( clusters[i] ) > weight( clusters[main] ) )
                main = i;
        }

        // the main body's copper to link to: pads, vias, track ends by point; fills by outline
        struct TARGET
        {
            Pt          at{};
            PCB_LAYER_ID layer = F_Cu;
            bool        all = false;   ///< a through hole: every copper layer
        };

        std::vector<TARGET> targets;
        std::vector<std::pair<PCB_LAYER_ID, const SHAPE_LINE_CHAIN*>> fills;
        std::vector<std::shared_ptr<SHAPE_POLY_SET>>                  keep;

        for( CN_ITEM* it : *clusters[main] )
        {
            if( !it->Valid() || !it->Parent() )
                continue;

            BOARD_CONNECTED_ITEM* p = it->Parent();

            if( p->Type() == PCB_ZONE_T )
            {
                if( CN_ZONE_LAYER* zl = dynamic_cast<CN_ZONE_LAYER*>( it ) )
                {
                    std::shared_ptr<SHAPE_POLY_SET> fill = static_cast<ZONE*>( p )->GetFilledPolysList( zl->GetLayer() );

                    if( fill && zl->SubpolyIndex() < fill->OutlineCount() )
                    {
                        keep.push_back( fill );
                        fills.emplace_back( zl->GetLayer(), &fill->Outline( zl->SubpolyIndex() ) );
                    }
                }
            }
            else if( p->Type() == PCB_VIA_T )
            {
                targets.push_back( { mmPt( p->GetPosition() ), F_Cu, true } );
            }
            else if( p->Type() == PCB_PAD_T )
            {
                PAD* pad = static_cast<PAD*>( p );
                targets.push_back( { mmPt( pad->GetPosition() ), pad->GetPrincipalLayer(), pad->HasHole() } );
            }
            else if( p->Type() == PCB_TRACE_T )
            {
                PCB_TRACK* t = static_cast<PCB_TRACK*>( p );
                targets.push_back( { mmPt( t->GetStart() ), t->GetLayer(), false } );
                targets.push_back( { mmPt( t->GetEnd() ), t->GetLayer(), false } );
            }
        }

        const double width = aRequest.contains( "width" ) && aRequest["width"].is_number() ? aRequest["width"].get<double>()
                                                                                             : netWidth( D, name );
        json         islands = json::array();

        for( size_t i = 0; i < clusters.size(); i++ )
        {
            if( i == main )
                continue;

            json pads = json::array(), vias = json::array();
            int  tracks = 0;

            struct SOURCE
            {
                Pt           at{};
                PCB_LAYER_ID layer = F_Cu;
                bool         all = false;
            };

            std::vector<SOURCE> sources;

            for( CN_ITEM* it : *clusters[i] )
            {
                if( !it->Valid() || !it->Parent() )
                    continue;

                BOARD_CONNECTED_ITEM* p = it->Parent();

                if( p->Type() == PCB_PAD_T )
                {
                    PAD*             pad = static_cast<PAD*>( p );
                    const FOOTPRINT* f = pad->GetParentFootprint();
                    pads.push_back( ( f ? str( f->GetReference() ) : std::string( "?" ) ) + "." + str( pad->GetNumber() ) );
                    sources.push_back( { mmPt( pad->GetPosition() ), pad->GetPrincipalLayer(), pad->HasHole() } );
                }
                else if( p->Type() == PCB_VIA_T )
                {
                    vias.push_back( pj( mmPt( p->GetPosition() ) ) );
                    sources.push_back( { mmPt( p->GetPosition() ), F_Cu, true } );
                }
                else if( p->Type() == PCB_TRACE_T || p->Type() == PCB_ARC_T )
                {
                    tracks++;
                }
            }

            if( pads.empty() && vias.empty() )
                continue;   // a scrap of fill or a loose track: nothing that needs its net

            // the shortest straight link on each layer, from a pad or via of the island to the main body
            struct LINK
            {
                double      len = std::numeric_limits<double>::infinity();
                Pt          a{}, b{};
                std::string layer;
                bool        fits = false;
                json        blocked = json::array();
            };

            std::vector<LINK> links;

            for( const std::string& lname : D.copper )
            {
                PCB_LAYER_ID lid = board->GetLayerID( wxString::FromUTF8( lname ) );
                LINK         best;
                best.layer = lname;

                for( const SOURCE& s : sources )
                {
                    if( !s.all && s.layer != lid )
                        continue;

                    for( const TARGET& t : targets )
                    {
                        if( !t.all && t.layer != lid )
                            continue;

                        if( dist( s.at, t.at ) < best.len )
                        {
                            best.len = dist( s.at, t.at );
                            best.a = s.at;
                            best.b = t.at;
                        }
                    }

                    for( const auto& [flayer, chain] : fills )
                    {
                        if( flayer != lid )
                            continue;

                        const VECTOR2I q( KiROUND( s.at[0] * IU ), KiROUND( s.at[1] * IU ) );
                        const VECTOR2I nearPt = chain->NearestPoint( q );
                        // step a little way into the copper so the link lands on it
                        Pt             b = mmPt( nearPt );
                        const Pt       dir = unit( sub( b, s.at ) );
                        b = add( b, mul( dir, width ) );

                        if( dist( s.at, b ) < best.len )
                        {
                            best.len = dist( s.at, b );
                            best.a = s.at;
                            best.b = b;
                        }
                    }
                }

                if( !std::isfinite( best.len ) || best.len > 25 )
                    continue;

                std::vector<CLASH> found;
                clashesOf( rulesOf( lname ), best.a, best.b, width, name, found );
                best.fits = found.empty();

                for( size_t k = 0; k < found.size() && k < 4; k++ )
                    best.blocked.push_back( found[k].with );

                links.push_back( best );
            }

            std::stable_sort( links.begin(), links.end(), []( const LINK& p, const LINK& q )
            {
                return p.fits != q.fits ? p.fits : p.len < q.len;
            } );

            if( links.size() > 3 )
                links.resize( 3 );

            json lj = json::array();

            for( const LINK& l : links )
            {
                json j = { { "layer", l.layer }, { "from", pj( l.a ) }, { "to", pj( l.b ) }, { "length_mm", r4( l.len ) }, { "width_mm", width },
                           { "fits", l.fits } };

                if( !l.fits )
                    j["blocked_by"] = l.blocked;

                lj.push_back( j );
            }

            total++;
            json row = { { "pads", pads }, { "vias", vias }, { "tracks", tracks }, { "links", lj } };

            if( lj.empty() )
            {
                // a surface pad with its pour on another layer and nothing of the net beside it: it was never fanned out
                std::set<std::string> on;

                for( const auto& [flayer, chain] : fills )
                    on.insert( str( board->GetLayerName( flayer ) ) );

                std::string names;

                for( const std::string& l : on )
                    names += ( names.empty() ? "" : ", " ) + l;

                row["needs"] = names.empty() ? "a track to the rest of its net: nothing of it is within 25 mm on the island's own layers"
                                             : "a via: its pour is on " + names + " and nothing of the net is within reach on the island's own layer";
            }

            islands.push_back( row );
        }

        if( !islands.empty() )
            nets.push_back( { { "net", bare( name ) }, { "islands", islands } } );
    }

    json notes = json::array();

    if( !anyFilled )
        notes.push_back( "No pour is filled: fill the zones first, or every pad of a poured net reads as an island." );

    return { { "filled", anyFilled }, { "nets", nets }, { "islands", total }, { "notes", notes },
             { "note", "Each island is a group of pads and vias its net's pour did not reach. links are straight tracks that would join it to "
                       "the net's main copper, the ones that keep every clearance first: lay one (a track edit), fill again and ask again." } };
}

} // namespace ANALYSIS
