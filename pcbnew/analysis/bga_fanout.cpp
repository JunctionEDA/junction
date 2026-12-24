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

#include "bga_fanout.h"

#include <algorithm>
#include <cmath>
#include <functional>
#include <map>
#include <regex>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <netclass.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_track.h>
#include <project/net_settings.h>
#include <zone.h>

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

const char* SUPPLY_RE = "^/?(?:[ADP]?GND\\w*|VSS\\w*|VDD\\w*|VCC\\w*|VCORE\\w*|VIO\\w*|\\+\\d[\\w.]*|\\d+V\\d*\\w*|V\\d+V\\d*)$";

double mm( int aNm ) { return aNm / 1e6; }

/// bga-fanout.ts rot(deg): (x, y) -> (x c + y s, -x s + y c)
struct ROT
{
    double c, s;
    explicit ROT( double aDeg ) : c( std::cos( aDeg * M_PI / 180 ) ), s( std::sin( aDeg * M_PI / 180 ) ) {}
    void operator()( double x, double y, double& ox, double& oy ) const
    {
        ox = x * c + y * s;
        oy = -x * s + y * c;
    }
};

/// route-geom.ts padsOf, as bga-fanout uses it.
struct PADI
{
    const PAD*  pad = nullptr;
    double      x = 0, y = 0, rot = 0, w = 0, h = 0;
    std::string number, net, layer;   ///< layer: the pad's first copper layer ("" when none)
    bool        smd = false;
    bool        literalFar = false;   ///< listed on a copper layer by name (not "*.Cu"), see `under`
};

std::string str( const wxString& s ) { return std::string( s.ToUTF8() ); }

std::vector<PADI> padsOf( const FOOTPRINT* aFp )
{
    std::vector<PADI> out;

    for( const PAD* pad : aFp->Pads() )
    {
        PADI p;
        p.pad = pad;
        p.x = mm( pad->GetPosition().x );
        p.y = mm( pad->GetPosition().y );
        p.rot = pad->GetOrientation().AsDegrees();
        VECTOR2I sz = pad->GetSize( pad->GetPrincipalLayer() );
        p.w = mm( sz.x );
        p.h = mm( sz.y );
        p.number = str( pad->GetNumber() );
        p.net = pad->GetNetCode() > 0 ? str( pad->GetNetname() ) : std::string();
        p.smd = pad->GetAttribute() == PAD_ATTRIB::SMD;
        LSEQ cu = LSET( pad->GetLayerSet() & LSET::AllCuMask() ).CuStack();
        p.layer = cu.empty() ? std::string() : str( LayerName( cu.front() ) );
        p.literalFar = pad->GetAttribute() != PAD_ATTRIB::PTH && pad->GetAttribute() != PAD_ATTRIB::NPTH;
        out.push_back( p );
    }

    return out;
}

double rnd( double v, double q ) { return std::round( v * q ) / q; }

double segDist( double x, double y, const double a[2], const double b[2] )
{
    double vx = b[0] - a[0], vy = b[1] - a[1], l2 = vx * vx + vy * vy;
    double t = l2 ? std::max( 0.0, std::min( 1.0, ( ( x - a[0] ) * vx + ( y - a[1] ) * vy ) / l2 ) ) : 0;
    return std::hypot( x - a[0] - vx * t, y - a[1] - vy * t );
}

} // namespace


NET_SIZES NetSizes( const BOARD* aBoard, const std::string& aNet )
{
    std::shared_ptr<NET_SETTINGS> ns = aBoard->GetDesignSettings().m_NetSettings;
    NETCLASS* dflt = ns->GetDefaultNetclass().get();
    NET_SIZES d;
    d.clearance = mm( dflt->GetClearance() );
    d.track = mm( dflt->GetTrackWidth() );
    d.viaD = mm( dflt->GetViaDiameter() );
    d.viaH = mm( dflt->GetViaDrill() );
    d.dpWidth = dflt->HasDiffPairWidth() ? mm( dflt->GetDiffPairWidth() ) : 0;
    d.dpGap = dflt->HasDiffPairGap() ? mm( dflt->GetDiffPairGap() ) : 0;

    if( aNet.empty() )
        return d;

    const NETINFO_ITEM* ni = aBoard->FindNet( wxString::FromUTF8( aNet ) );
    const NETCLASS*     nc = ni ? ni->GetNetClass() : nullptr;

    if( !nc )
        return d;

    NET_SIZES r = d;

    if( nc->HasClearance() ) r.clearance = mm( nc->GetClearance() );
    if( nc->HasTrackWidth() ) r.track = mm( nc->GetTrackWidth() );
    if( nc->HasViaDiameter() ) r.viaD = mm( nc->GetViaDiameter() );
    if( nc->HasViaDrill() ) r.viaH = mm( nc->GetViaDrill() );
    if( nc->HasDiffPairWidth() ) r.dpWidth = mm( nc->GetDiffPairWidth() );
    if( nc->HasDiffPairGap() ) r.dpGap = mm( nc->GetDiffPairGap() );

    return r;
}


std::string JsNumber( double v )
{
    // JavaScript's String(number) for the values the messages carry (short decimals)
    if( std::isfinite( v ) && v == std::floor( v ) && std::abs( v ) < 1e15 )
        return std::to_string( (long long) v );

    char buf[64];

    for( int prec = 1; prec <= 17; ++prec )
    {
        snprintf( buf, sizeof buf, "%.*g", prec, v );

        if( std::strtod( buf, nullptr ) == v )
            break;
    }

    return buf;
}



bool BgaGrid( const FOOTPRINT* aFp, BGA_GRID& aGrid )
{
    double fx = mm( aFp->GetPosition().x ), fy = mm( aFp->GetPosition().y );
    ROT    back( -aFp->GetOrientation().AsDegrees() );
    std::vector<PADI> pads;

    for( const PADI& p : padsOf( aFp ) )
    {
        if( p.smd && !p.number.empty() )
            pads.push_back( p );
    }

    if( pads.size() < 9 )
        return false;

    std::vector<double> lx, ly;

    for( const PADI& p : pads )
    {
        double x, y;
        back( p.x - fx, p.y - fy, x, y );
        lx.push_back( x );
        ly.push_back( y );
    }

    auto axis = []( const std::vector<double>& vs, std::vector<double>& s, double& pitch )
    {
        std::set<double> u;

        for( double v : vs )
            u.insert( std::round( v * 1000 ) / 1000 );

        s.assign( u.begin(), u.end() );
        pitch = 0;
        bool any = false;

        for( size_t i = 1; i < s.size(); ++i )
        {
            double d = s[i] - s[i - 1];

            if( !any || d < pitch )
                pitch = d;

            any = true;
        }
    };

    std::vector<double> sx, sy;
    double              px, py;
    axis( lx, sx, px );
    axis( ly, sy, py );

    if( !( px > 0.2 ) || !( py > 0.2 ) )
        return false;

    int cols = (int) std::lround( ( sx.back() - sx.front() ) / px ) + 1;
    int rows = (int) std::lround( ( sy.back() - sy.front() ) / py ) + 1;

    if( cols < 3 || rows < 3 )
        return false;

    int interior = 0;

    for( size_t k = 0; k < lx.size(); ++k )
    {
        double i = ( lx[k] - sx.front() ) / px, j = ( ly[k] - sy.front() ) / py;

        if( std::abs( i - std::round( i ) ) > 0.05 || std::abs( j - std::round( j ) ) > 0.05 )
            return false;

        long ii = std::lround( i ), jj = std::lround( j );

        if( ii > 0 && jj > 0 && ii < cols - 1 && jj < rows - 1 )
            interior++;
    }

    if( interior < std::max( 1.0, ( cols - 2 ) * ( rows - 2 ) * 0.25 ) )
        return false;

    aGrid.pitchX = px;
    aGrid.pitchY = py;
    aGrid.cols = cols;
    aGrid.rows = rows;
    aGrid.balls = (int) pads.size();
    return true;
}


std::vector<const FOOTPRINT*> BgaFootprints( const BOARD* aBoard )
{
    std::vector<const FOOTPRINT*> out;
    BGA_GRID                      g;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( BgaGrid( fp, g ) )
            out.push_back( fp );
    }

    return out;
}


BGA_PLAN BgaFanout( const BOARD* aBoard, const FOOTPRINT* aFp, const BGA_OPTIONS& o )
{
    BGA_PLAN plan;
    plan.ref = str( aFp->GetReference() );

    if( plan.ref.empty() )
        plan.ref = "?";

    plan.hasGrid = BgaGrid( aFp, plan.grid );

    if( !plan.hasGrid )
    {
        plan.note = plan.ref + " is not a grid array (its pads do not stand on a ball grid)";
        return plan;
    }

    const BGA_GRID& grid = plan.grid;
    const BOARD_DESIGN_SETTINGS& bds = aBoard->GetDesignSettings();
    (void) bds;
    NET_SIZES s = NetSizes( aBoard, std::string() );   // the Default class: drc.ts designSettings' clearance, trackWidth, via
    double fx = mm( aFp->GetPosition().x ), fy = mm( aFp->GetPosition().y ), frot = aFp->GetOrientation().AsDegrees();
    ROT    back( -frot ), fwd( frot );

    std::vector<PADI> pads;

    for( const PADI& p : padsOf( aFp ) )
    {
        if( p.smd && !p.number.empty() )
            pads.push_back( p );
    }

    std::vector<std::pair<double, double>> loc;
    double minX = 1e300, minY = 1e300;

    for( const PADI& p : pads )
    {
        double x, y;
        back( p.x - fx, p.y - fy, x, y );
        loc.emplace_back( x, y );
        minX = std::min( minX, x );
        minY = std::min( minY, y );
    }

    // how many rings can leave on the surface: the outer one, and one more for every track that fits between two balls
    NET_SIZES first = s;

    for( const PADI& p : pads )
    {
        if( !p.net.empty() )
        {
            first = NetSizes( aBoard, p.net );
            break;
        }
    }

    double tw = o.width > 0 ? o.width : ( first.track > 0 ? first.track : s.track );
    double tc = first.clearance;
    double tv = o.viaSize > 0 ? o.viaSize : ( first.viaD > 0 ? first.viaD : s.viaD );
    double pitch = std::min( grid.pitchX, grid.pitchY ), ballD = 0;

    for( const PADI& p : pads )
        ballD = std::max( ballD, std::max( p.w, p.h ) );

    auto between = [&]( double wide )
    {
        return std::max( 0, (int) std::floor( ( pitch - wide - tc ) / ( tw + tc ) + 1e-6 ) );
    };

    int surface = 1 + between( ballD ), perLayer = 1 + between( tv );
    int skipRings = o.autoRings ? surface : std::max( 0, o.skipRings );
    std::set<std::string> nets( o.nets.begin(), o.nets.end() );
    std::regex supply( o.supplies.empty() ? SUPPLY_RE : o.supplies, std::regex::ECMAScript | std::regex::icase );
    auto isSupply = [&]( const std::string& n ) { return std::regex_search( n, supply ); };

    // vias and copper already there (a ball fanned before keeps its via)
    struct VIA_AT { double x, y, r; std::string net; };
    struct TRK { double a[2], b[2]; double r; std::string layer, net; };
    std::vector<VIA_AT> viasAt;
    std::vector<TRK>    tracks;

    for( const PCB_TRACK* t : aBoard->Tracks() )
    {
        std::string n = t->GetNetCode() > 0 ? str( t->GetNetname() ) : std::string();

        if( t->Type() == PCB_VIA_T )
        {
            const PCB_VIA* v = static_cast<const PCB_VIA*>( t );
            viasAt.push_back( { mm( v->GetPosition().x ), mm( v->GetPosition().y ),
                                mm( v->GetWidth( PADSTACK::ALL_LAYERS ) ) / 2, n } );
        }
        else if( t->Type() == PCB_TRACE_T )
        {
            TRK k;
            k.a[0] = mm( t->GetStart().x );
            k.a[1] = mm( t->GetStart().y );
            k.b[0] = mm( t->GetEnd().x );
            k.b[1] = mm( t->GetEnd().y );
            k.r = mm( t->GetWidth() ) / 2;
            k.layer = str( LayerName( t->GetLayer() ) );
            k.net = n;
            tracks.push_back( k );
        }
    }

    size_t before = viasAt.size();
    double reach = std::hypot( grid.cols * grid.pitchX, grid.rows * grid.pitchY ) / 2 + 2;

    struct OTHER { PADI p; };
    std::vector<OTHER> others;

    for( const FOOTPRINT* it : aBoard->Footprints() )
    {
        if( it == aFp )
            continue;

        if( std::hypot( mm( it->GetPosition().x ) - fx, mm( it->GetPosition().y ) - fy ) > reach + 10 )
            continue;

        for( const PADI& q : padsOf( it ) )
        {
            if( std::hypot( q.x - fx, q.y - fy ) <= reach )
                others.push_back( { q } );
        }
    }

    auto padDist = []( const PADI& q, double x, double y )
    {
        ROT    r( -q.rot );
        double lx, ly;
        // util.ts rotator(deg)(x, y) turns by -deg in the editor's frame: the same formula as rot() here
        r( x - q.x, y - q.y, lx, ly );
        return std::hypot( std::max( 0.0, std::abs( lx ) - q.w / 2 ), std::max( 0.0, std::abs( ly ) - q.h / 2 ) );
    };

    auto blocked = [&]( double x, double y, double r, double clr, const std::string& net, double px, double py,
                        double w, const std::string& layer ) -> std::string
    {
        for( const VIA_AT& v : viasAt )
        {
            if( v.net != net && std::hypot( v.x - x, v.y - y ) < v.r + r + clr )
                return "another net's via (" + ( v.net.empty() ? std::string( "no net" ) : v.net ) + ") is in the way";
        }

        for( const TRK& q : tracks )
        {
            if( q.net == net )
                continue;

            bool hit = segDist( x, y, q.a, q.b ) < q.r + r + clr;

            if( !hit && q.layer == layer )
            {
                for( double f : { 0.25, 0.5, 0.75 } )
                {
                    if( segDist( px + ( x - px ) * f, py + ( y - py ) * f, q.a, q.b ) < q.r + w / 2 + clr )
                    {
                        hit = true;
                        break;
                    }
                }
            }

            if( hit )
                return "a track of " + ( q.net.empty() ? std::string( "no net" ) : q.net ) + " on " + q.layer + " is in the way";
        }

        for( const OTHER& q : others )
        {
            if( q.p.net != net && padDist( q.p, x, y ) < r + clr )
                return "a pad of " + ( q.p.net.empty() ? std::string( "no net" ) : q.p.net ) + " under the package is in the way";
        }

        return std::string();
    };

    std::map<std::string, size_t> skippedAt;
    auto skip = [&]( const std::string& aKey, const std::string& aWhy )
    {
        auto it = skippedAt.find( aKey );

        if( it != skippedAt.end() )
        {
            plan.skipped[it->second].second = aWhy;
            return;
        }

        skippedAt[aKey] = plan.skipped.size();
        plan.skipped.emplace_back( aKey, aWhy );
    };

    std::vector<std::function<void()>> later;

    for( size_t i = 0; i < pads.size(); ++i )
    {
        const PADI& p = pads[i];
        std::string net = p.net, key = p.number;
        double lx = loc[i].first, ly = loc[i].second;
        int col = (int) std::lround( ( lx - minX ) / grid.pitchX ), row = (int) std::lround( ( ly - minY ) / grid.pitchY );
        int ring = std::min( std::min( col, row ), std::min( grid.cols - 1 - col, grid.rows - 1 - row ) );

        if( net.empty() || net.rfind( "unconnected-", 0 ) == 0 )
        {
            skip( key, "no net" );
            continue;
        }

        if( o.hasNets && !nets.count( net ) )
        {
            skip( key, "not one of the nets asked for" );
            continue;
        }

        bool sup = isSupply( net );

        if( ring < skipRings && !sup )
        {
            skip( key, "ring " + std::to_string( ring + 1 ) + ": escapes on " + ( p.layer.empty() ? std::string( "the top" ) : p.layer ) + " layer" );
            plan.balls.push_back( { key, net, ring, false, 0, 0, "outer ring" } );
            continue;
        }

        NET_SIZES nc = NetSizes( aBoard, net );
        double vs = o.viaSize > 0 ? o.viaSize : ( nc.viaD > 0 ? nc.viaD : s.viaD );
        double vd = o.viaDrill > 0 ? o.viaDrill : ( nc.viaH > 0 ? nc.viaH : s.viaH );
        double w = o.width > 0 ? o.width : std::min( nc.track > 0 ? nc.track : s.track, std::max( 0.1, vs * 0.5 ) );
        double clr = nc.clearance;
        double padR = std::max( p.w, p.h ) / 2;
        bool   had = false;

        for( size_t k = 0; k < before; ++k )
        {
            if( std::hypot( viasAt[k].x - p.x, viasAt[k].y - p.y ) < std::min( grid.pitchX, grid.pitchY ) * 0.75
                && viasAt[k].net == net )
            {
                had = true;
                break;
            }
        }

        if( had )
        {
            skip( key, "already has a via" );
            continue;
        }

        // away from the package centre, the middle column and row to the right and down
        int    dx = col < ( grid.cols - 1 ) / 2.0 ? -1 : 1, dy = row < ( grid.rows - 1 ) / 2.0 ? -1 : 1;
        double gap = std::hypot( grid.pitchX / 2, grid.pitchY / 2 ) - padR - vs / 2;
        bool   fits = gap + 1e-6 >= clr;
        std::string layer = p.layer.empty() ? std::string( "F.Cu" ) : p.layer;

        if( fits )
        {
            // the usual corner first; a ball whose corner is taken waits until every other ball has its own, then
            // takes another corner that is still free (sideways before inwards)
            auto place = [&plan, &viasAt, &tracks, &blocked, &grid, &fwd, p, net, key, ring, vs, vd, w, clr, layer](
                                 int sx, int sy, bool moved ) -> std::string
            {
                double ox, oy;
                fwd( ( sx * grid.pitchX ) / 2, ( sy * grid.pitchY ) / 2, ox, oy );
                double vx = p.x + ox, vy = p.y + oy;
                const VIA_AT* mine = nullptr;

                for( const VIA_AT& v : viasAt )
                {
                    if( v.net == net && std::hypot( v.x - vx, v.y - vy ) < vs / 2 )
                    {
                        mine = &v;
                        break;
                    }
                }

                std::string why = mine ? std::string() : blocked( vx, vy, vs / 2, clr, net, p.x, p.y, w, layer );

                if( !why.empty() )
                    return why;

                double tx = mine ? mine->x : vx, ty = mine ? mine->y : vy;
                BGA_ITEM t;
                t.x1 = p.x; t.y1 = p.y; t.x2 = tx; t.y2 = ty; t.width = w; t.layer = layer; t.net = net;
                plan.items.push_back( t );

                if( !mine )
                {
                    BGA_ITEM v;
                    v.via = true; v.x1 = vx; v.y1 = vy; v.size = vs; v.drill = vd; v.net = net;
                    plan.items.push_back( v );
                    viasAt.push_back( { vx, vy, vs / 2, net } );
                    plan.vias++;
                }

                TRK k;
                k.a[0] = p.x; k.a[1] = p.y; k.b[0] = tx; k.b[1] = ty; k.r = w / 2; k.layer = layer; k.net = net;
                tracks.push_back( k );

                if( moved )
                    plan.moved++;

                plan.balls.push_back( { key, net, ring, true, rnd( tx, 1e4 ), rnd( ty, 1e4 ),
                                        moved ? "its usual corner was taken" : mine ? "joins its net's via" : "" } );
                return std::string();
            };

            std::string why0 = place( dx, dy, false );

            if( !why0.empty() )
            {
                later.push_back( [place, dx, dy, why0, key, &skip]()
                                 {
                                     const int alt[3][2] = { { dx, -dy }, { -dx, dy }, { -dx, -dy } };

                                     for( const auto& a : alt )
                                     {
                                         if( place( a[0], a[1], true ).empty() )
                                             return;
                                     }

                                     skip( key, why0 + ", and no other corner of the ball is free" );
                                 } );
            }
        }
        else if( o.viaInPad )
        {
            if( vs > std::min( p.w, p.h ) + 1e-6 )
            {
                skip( key, "a " + JsNumber( vs ) + " mm via is larger than the " + JsNumber( std::min( p.w, p.h ) ) + " mm ball pad" );
                continue;
            }

            BGA_ITEM v;
            v.via = true; v.x1 = p.x; v.y1 = p.y; v.size = vs; v.drill = vd; v.net = net;
            plan.items.push_back( v );
            viasAt.push_back( { p.x, p.y, vs / 2, net } );
            plan.vias++;
            plan.inPad++;
            plan.balls.push_back( { key, net, ring, true, rnd( p.x, 1e4 ), rnd( p.y, 1e4 ), "via in pad" } );
        }
        else
        {
            char g[32];
            snprintf( g, sizeof g, "%.3f", gap );
            skip( key, "no room between the balls: " + std::string( g ) + " mm to the next ball for " + JsNumber( clr )
                               + " mm clearance at " + JsNumber( grid.pitchX )
                               + " mm pitch (allow via in pad, or a smaller via)" );
        }
    }

    for( auto& f : later )
        f();

    // which layer each ring leaves on
    std::vector<std::string> copper;

    for( PCB_LAYER_ID l : aBoard->GetEnabledLayers().CuStack() )
        copper.push_back( str( BOARD::GetStandardLayerName( l ) ) );

    if( copper.empty() )
        copper = { "F.Cu", "B.Cu" };

    std::string padLayer = pads[0].layer.empty() ? std::string( "F.Cu" ) : pads[0].layer;
    std::string far_ = padLayer == copper.front() ? copper.back() : copper.front();
    double bx0 = 1e300, bx1 = -1e300, by0 = 1e300, by1 = -1e300;

    for( const PADI& p : pads )
    {
        bx0 = std::min( bx0, p.x ); bx1 = std::max( bx1, p.x );
        by0 = std::min( by0, p.y ); by1 = std::max( by1, p.y );
    }

    std::map<std::string, std::string> planeOn;

    for( const ZONE* z : aBoard->Zones() )
    {
        std::string zn = z->GetNetCode() > 0 ? str( z->GetNetname() ) : std::string();

        if( zn.empty() || !isSupply( zn ) || !z->Outline() || z->Outline()->OutlineCount() == 0 )
            continue;

        const SHAPE_LINE_CHAIN& o0 = z->Outline()->COutline( 0 );

        if( o0.PointCount() < 3 )
            continue;

        BOX2I  bb = o0.BBox();
        double zx0 = mm( bb.GetLeft() ), zx1 = mm( bb.GetRight() ), zy0 = mm( bb.GetTop() ), zy1 = mm( bb.GetBottom() );

        if( zx0 > bx0 || zx1 < bx1 || zy0 > by0 || zy1 < by1 )
            continue;

        for( PCB_LAYER_ID l : z->GetLayerSet().CuStack() )
        {
            std::string name = str( BOARD::GetStandardLayerName( l ) );

            if( !planeOn.count( name ) )
                planeOn[name] = zn;
        }
    }

    int under = 0;

    for( const OTHER& q : others )
    {
        if( q.p.literalFar && q.p.pad->IsOnLayer( aBoard->GetLayerID( wxString::FromUTF8( far_ ) ) )
            && q.p.x >= bx0 && q.p.x <= bx1 && q.p.y >= by0 && q.p.y <= by1 )
        {
            under++;
        }
    }

    for( const std::string& l : copper )
    {
        if( l == padLayer )
        {
            plan.layers.push_back( { l, skipRings, skipRings > 0, skipRings > 0 ? "" : "every ball is fanned to a via" } );
            continue;
        }

        bool        inner = l != copper.front() && l != copper.back();
        std::string why;

        if( inner && planeOn.count( l ) )
            why = "a " + planeOn[l] + " plane";
        else if( l == far_ && under >= 4 )
            why = std::to_string( under ) + " pads of other parts under the package (bypass capacitors) fill the channels";

        plan.layers.push_back( { l, why.empty() ? perLayer : 0, why.empty(), why } );
    }

    struct RINGACC { int balls = 0; std::vector<std::string> nets; std::set<std::string> seen; };
    std::map<int, RINGACC> byRing;

    for( const BGA_BALL& b : plan.balls )
    {
        if( isSupply( b.net ) )
            continue;

        RINGACC& e = byRing[b.ring];
        e.balls++;

        if( e.seen.insert( b.net ).second )
            e.nets.push_back( b.net );
    }

    struct FREE { std::string layer; int left; };
    std::vector<FREE> freeL;

    for( const BGA_LAYER& l : plan.layers )
    {
        if( l.usable && l.layer != padLayer )
            freeL.push_back( { l.layer, l.rings } );
    }

    int shortRings = 0;

    for( auto& [ring, e] : byRing )
    {
        BGA_RING r;
        r.ring = ring + 1;
        r.how = "via";

        if( ring < skipRings )
        {
            r.layer = padLayer;
            r.how = "surface";
        }
        else
        {
            auto f = std::find_if( freeL.begin(), freeL.end(), []( const FREE& x ) { return x.left > 0; } );

            if( f != freeL.end() )
            {
                r.layer = f->layer;
                f->left--;
            }
            else
            {
                shortRings++;
            }
        }

        r.balls = e.balls;
        r.nets = e.nets;
        plan.rings.push_back( r );
    }

    if( shortRings )
    {
        int more = (int) std::ceil( shortRings / (double) perLayer );
        plan.note = std::to_string( shortRings ) + " inner ring" + ( shortRings == 1 ? " has" : "s have" )
                    + " no layer to leave on: at " + JsNumber( pitch ) + " mm pitch a signal layer takes "
                    + std::to_string( perLayer ) + " ring" + ( perLayer == 1 ? "" : "s" ) + " ("
                    + std::to_string( perLayer - 1 ) + " track" + ( perLayer == 2 ? "" : "s" )
                    + " between two vias), so " + std::to_string( more ) + " more signal layer"
                    + ( more == 1 ? " is" : "s are" )
                    + " needed (or a smaller via, a thinner track, or parts moved off the layers that are blocked)";
    }

    if( !plan.vias && plan.note.empty() )
        plan.note = plan.skipped.empty() ? "nothing to fan out" : "nothing to fan out: see skipped";

    return plan;
}


json BgaPlanJson( const BGA_PLAN& aPlan )
{
    json grid = nullptr;

    if( aPlan.hasGrid )
    {
        grid = { { "pitchX", aPlan.grid.pitchX }, { "pitchY", aPlan.grid.pitchY }, { "cols", aPlan.grid.cols },
                 { "rows", aPlan.grid.rows }, { "balls", aPlan.grid.balls } };
    }

    json items = json::array();

    for( const BGA_ITEM& it : aPlan.items )
    {
        if( it.via )
            items.push_back( { { "type", "via" }, { "at", { it.x1, it.y1 } }, { "size", it.size }, { "drill", it.drill }, { "net", it.net } } );
        else
            items.push_back( { { "type", "track" }, { "start", { it.x1, it.y1 } }, { "end", { it.x2, it.y2 } }, { "width", it.width },
                               { "layer", it.layer }, { "net", it.net } } );
    }

    json balls = json::array();

    for( const BGA_BALL& b : aPlan.balls )
    {
        json j = { { "pad", b.pad }, { "net", b.net }, { "ring", b.ring } };
        j["via"] = b.hasVia ? json( { b.vx, b.vy } ) : json( nullptr );

        if( !b.why.empty() )
            j["why"] = b.why;

        balls.push_back( j );
    }

    json skipped = json::object();

    for( const auto& [pad, why] : aPlan.skipped )
        skipped[pad] = why;

    json rings = json::array();

    for( const BGA_RING& r : aPlan.rings )
    {
        rings.push_back( { { "ring", r.ring }, { "layer", r.layer.empty() ? json( nullptr ) : json( r.layer ) }, { "how", r.how },
                           { "balls", r.balls }, { "nets", r.nets } } );
    }

    json layers = json::array();

    for( const BGA_LAYER& l : aPlan.layers )
    {
        json j = { { "layer", l.layer }, { "rings", l.rings }, { "usable", l.usable } };

        if( !l.why.empty() )
            j["why"] = l.why;

        layers.push_back( j );
    }

    json out = { { "ref", aPlan.ref }, { "grid", grid }, { "items", items }, { "vias", aPlan.vias }, { "inPad", aPlan.inPad },
                 { "balls", balls }, { "skipped", skipped }, { "rings", rings }, { "layers", layers }, { "moved", aPlan.moved } };

    if( !aPlan.note.empty() )
        out["note"] = aPlan.note;

    return out;
}


json BgaFanoutJson( const BOARD* aBoard, const json& aRequest )
{
    std::vector<const FOOTPRINT*> bgas = BgaFootprints( aBoard );
    std::string                   ref = aRequest.value( "ref", std::string() );

    if( ref.empty() )
    {
        json list = json::array();
        BGA_GRID g;

        for( const FOOTPRINT* fp : bgas )
        {
            BgaGrid( fp, g );
            list.push_back( { { "id", str( fp->m_Uuid.AsString() ) }, { "ref", str( fp->GetReference() ) },
                              { "grid", { { "pitchX", g.pitchX }, { "pitchY", g.pitchY }, { "cols", g.cols }, { "rows", g.rows }, { "balls", g.balls } } } } );
        }

        return { { "footprints", list } };
    }

    const FOOTPRINT* fp = nullptr;

    for( const FOOTPRINT* f : aBoard->Footprints() )
    {
        if( str( f->GetReference() ) == ref || str( f->m_Uuid.AsString() ) == ref )
        {
            fp = f;
            break;
        }
    }

    if( !fp )
        return { { "error", "There is no footprint " + ref + " on the board." } };

    BGA_OPTIONS o;
    const json& sr = aRequest.contains( "skip_rings" ) ? aRequest["skip_rings"] : json( 1 );

    if( sr.is_string() && sr.get<std::string>() == "auto" )
        o.autoRings = true;
    else if( sr.is_number() )
        o.skipRings = (int) std::floor( sr.get<double>() );

    o.viaInPad = aRequest.value( "via_in_pad", false );
    o.viaSize = aRequest.value( "via_size", 0.0 );
    o.viaDrill = aRequest.value( "via_drill", 0.0 );
    o.width = aRequest.value( "width", 0.0 );

    if( aRequest.contains( "nets" ) && aRequest["nets"].is_array() )
    {
        o.hasNets = true;

        for( const json& n : aRequest["nets"] )
        {
            if( n.is_string() )
                o.nets.push_back( n.get<std::string>() );
        }
    }

    return BgaPlanJson( BgaFanout( aBoard, fp, o ) );
}

} // namespace ANALYSIS
