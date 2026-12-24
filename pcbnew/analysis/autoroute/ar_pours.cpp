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

// The autorouter's pours option: ground and power pours planned by the router itself, for boards that carry real
// current.  How it runs (RouteWithPours):
//
//  1. The nets: the board's ground (the ground-named net with the most pads), and every supply that carries at least
//     pours.minCurrent amps.  A supply's current is the one the caller gives (pours.currents), else the Constraint
//     Manager's (the host adds it), else what its net class's track width carries (IPC-2221 at the stackup's copper, as
//     the current-carrying DRC checks), else, for a supply with two or more power-sized pads, what a 1 mm track carries.
//  2. The width each supply needs: IPC-2221 for its current and the allowed rise (the same formula as that DRC).
//  3. The layers: ground on every layer of a one or two layer board; on four and more, on the outer layers and the
//     first inner layer (a solid reference plane), and the last inner layer is the supplies' plane (the one with most
//     current gets it whole, others an island round their pads when one fits).  A layer another net already pours is
//     left alone, and an existing pour is never covered: the new outlines go round it.
//  4. The supplies without a plane are routed first, on their own, with tracks as wide as their current needs (that
//     track is the guaranteed neck); a connection that cannot be laid that way gets vias, then half the width.  Each is
//     then poured round its tracks, vias and pads on each layer it uses.
//  5. Everything else is routed round the pours (the router's pour model: thermal spokes, stitch tracks, zone ends).
//  6. Vias: wherever the current changes layer (a pad that drops into a plane, a via of a supply's track) as many side
//     by side as the current needs (IPC-2221 for the barrel), and a stitching grid over each net poured on two layers.
//
// The pours come back as zones for the host to add (outline and holes, one layer each, with the clearance, minimum
// width, thermal relief settings and priority to give them); the host refills the zones after laying the tracks.

#include "ar_router.h"
#include "ar_names.h"
#include "ar_router_util.h"

#include "../board_physics.h"
#include "../constraint_model.h"

#include <board.h>
#include <netinfo.h>
#include <wx/ffile.h>
#include <wx/filename.h>

#include <clipper2/clipper.h>
#include <regex>

#include <algorithm>
#include <cmath>
#include <set>

namespace ANALYSIS
{
namespace AR
{

namespace
{
using Paths = Clipper2Lib::Paths64;
using Path = Clipper2Lib::Path64;

constexpr double SCALE = 1e6;   // nanometres

Path toPath( const std::vector<Pt>& aPts )
{
    Path p;

    for( const Pt& q : aPts )
        p.push_back( Clipper2Lib::Point64( (int64_t) std::llround( q[0] * SCALE ), (int64_t) std::llround( q[1] * SCALE ) ) );

    return p;
}

std::vector<Pt> fromPath( const Path& aPath )
{
    std::vector<Pt> out;

    for( const Clipper2Lib::Point64& p : aPath )
        out.push_back( { p.x / SCALE, p.y / SCALE } );

    return out;
}

Paths grow( const Paths& aIn, double aMm )
{
    if( aIn.empty() )
        return aIn;

    return Clipper2Lib::InflatePaths( aIn, aMm * SCALE, Clipper2Lib::JoinType::Round, Clipper2Lib::EndType::Polygon, 2.0, 0.005 * SCALE );
}

/// A track (or a point) as copper r wide on each side.
Paths capsule( const Pt& a, const Pt& b, double r )
{
    Paths in{ toPath( { a, b } ) };
    return Clipper2Lib::InflatePaths( in, r * SCALE, Clipper2Lib::JoinType::Round, Clipper2Lib::EndType::Round, 2.0, 0.005 * SCALE );
}

Paths unite( const Paths& a, const Paths& b = {} )
{
    return Clipper2Lib::Union( a, b, Clipper2Lib::FillRule::NonZero );
}

Paths cut( const Paths& a, const Paths& b )
{
    if( b.empty() )
        return a;

    return Clipper2Lib::Difference( a, b, Clipper2Lib::FillRule::NonZero );
}

double areaOf( const Paths& p )
{
    double a = 0;

    for( const Path& q : p )
        a += Clipper2Lib::Area( q );

    return std::abs( a ) / ( SCALE * SCALE );
}

/// Each outline with its holes (a PolyTree walk; an island inside a hole is an outline of its own).
void outlines( const Clipper2Lib::PolyPath64& aNode, std::vector<std::vector<std::vector<Pt>>>& aOut )
{
    for( size_t i = 0; i < aNode.Count(); i++ )
    {
        const Clipper2Lib::PolyPath64* outer = aNode.Child( i );
        std::vector<std::vector<Pt>>   poly{ fromPath( outer->Polygon() ) };

        for( size_t j = 0; j < outer->Count(); j++ )
        {
            const Clipper2Lib::PolyPath64* hole = outer->Child( j );
            poly.push_back( fromPath( hole->Polygon() ) );
            outlines( *hole, aOut );
        }

        if( poly[0].size() >= 3 )
            aOut.push_back( std::move( poly ) );
    }
}

std::vector<std::vector<std::vector<Pt>>> outlinesOf( const Paths& aPaths )
{
    Clipper2Lib::Clipper64   c;
    Clipper2Lib::PolyTree64  tree;
    c.AddSubject( aPaths );
    c.Execute( Clipper2Lib::ClipType::Union, Clipper2Lib::FillRule::NonZero, tree );
    std::vector<std::vector<std::vector<Pt>>> out;
    outlines( tree, out );
    return out;
}

struct PadRef
{
    Pt               p{};
    double           w = 0, h = 0, rot = 0;
    bool             circle = false, tht = false;
    std::vector<int> layers;
};

/// A pad's copper as a polygon (its rectangle turned, or its circle), grown by aGrow.
Paths padPaths( const PadRef& aPad, double aGrow )
{
    if( aPad.circle )
        return capsule( aPad.p, aPad.p, std::max( aPad.w, aPad.h ) / 2 + aGrow );

    const double c = std::cos( aPad.rot * M_PI / 180 ), s = std::sin( -aPad.rot * M_PI / 180 );
    std::vector<Pt> pts;

    for( const auto& k : { std::array<double, 2>{ -1, -1 }, { 1, -1 }, { 1, 1 }, { -1, 1 } } )
    {
        const double x = k[0] * aPad.w / 2, y = k[1] * aPad.h / 2;
        pts.push_back( { aPad.p[0] + x * c - y * s, aPad.p[1] + x * s + y * c } );
    }

    return grow( Paths{ toPath( pts ) }, aGrow );
}

/// IPC-2221's width for a current (the current-carrying DRC's formula), mm.
double widthFor( double aAmps, double aRise, double aThick, bool aInner )
{
    return CM::Ipc2221Width( aAmps, aRise, aThick, aInner );
}

/// What one via of a drill carries (the current DRC's formula for a via barrel).
double viaAmps( double aDrill, double aRise )
{
    return Ipc2221Amps( M_PI * ( aDrill + CM::VIA_PLATING_MM ) * CM::VIA_PLATING_MM, aRise, false );
}

/// Add tracks and vias of a run to a model, as if they were on the board.
void addTracks( MDoc& D, const std::vector<RouteItem>& aItems )
{
    if( aItems.empty() )
        return;

    const auto ix = ConductorIndex( D );
    const size_t first = D.items.size();

    for( size_t i = 0; i < aItems.size(); i++ )
    {
        MItem it;
        it.kind = aItems[i].via ? MItem::VIA : MItem::SEGMENT;
        it.id = "pours-track-" + std::to_string( first + i );
        D.items.push_back( std::move( it ) );
    }

    Repoint( D, ix );

    for( size_t i = 0; i < aItems.size(); i++ )
    {
        const RouteItem& r = aItems[i];
        MCond            c;
        c.item = &D.items[first + i];
        c.net = r.net;

        if( r.via )
        {
            c.kind = MCond::VIA;
            c.size = r.size;
            c.drill = r.drill;
            const Pt a{ r.x1, r.y1 };
            auto     i0 = D.copper.begin(), i1 = D.copper.end() - 1;

            if( r.span.size() == 2 )
            {
                auto a0 = std::find( D.copper.begin(), D.copper.end(), r.span[0] );
                auto a1 = std::find( D.copper.begin(), D.copper.end(), r.span[1] );

                if( a0 != D.copper.end() && a1 != D.copper.end() )
                {
                    i0 = std::min( a0, a1 );
                    i1 = std::max( a0, a1 );
                }
            }

            c.layers.assign( i0, i1 + 1 );
            c.shape = mk( Shape::Circle( a[0], a[1], r.size / 2 ) );
            c.anchors = { a };
        }
        else
        {
            c.kind = MCond::SEGMENT;
            const Pt a{ r.x1, r.y1 }, b{ r.x2, r.y2 };
            c.layers = { r.layer };
            c.width = r.width;
            c.shape = mk( Shape::Seg( a, b, r.width / 2 ) );
            c.anchors = { a, b };
        }

        c.bbox = shapeBBox( *c.shape );
        D.netlist.conductors.push_back( std::move( c ) );
    }

    // the conductors grew: the clusters hold pointers into them
    Recluster( D );
}

/// Add the planned pours to a model as zones (not filled yet: the router models their fill).
void addZones( MDoc& D, const std::vector<PlannedPour>& aPours )
{
    if( aPours.empty() )
        return;

    const auto ix = ConductorIndex( D );

    for( size_t i = 0; i < aPours.size(); i++ )
    {
        const PlannedPour& p = aPours[i];
        MItem              it;
        it.kind = MItem::ZONE;
        it.id = "pours-zone-" + std::to_string( i );
        MZone& z = it.zone;
        z.net = p.net;
        z.layers = { p.layer };
        z.polygons = p.polygons;
        z.hasConnectClearance = true;
        z.connectClearance = p.clearance;
        z.hasMinThickness = true;
        z.minThickness = p.minThickness;
        z.thermalGap = p.thermalGap;
        z.thermalSpokeWidth = p.spokeWidth;
        z.padConnection = p.padConnection;
        D.items.push_back( std::move( it ) );
    }

    Repoint( D, ix );
}

struct NetPlanP
{
    std::string         net, role, source;
    double              amps = 0, width = 0, laid = 0, clr = 0.2, viaDrill = 0.3, viaD = 0.6, perVia = 0;
    int                 outer = 0;              ///< the outer layer its pads mostly sit on
    int                 plane = -1;             ///< its inner plane layer, -1 none
    bool                wholePlane = false;
    bool                tracks = false;         ///< routed first as wide tracks, poured round them
    bool                switching = false;      ///< a converter's switch node: kept small, never a plane (it radiates)
    std::vector<PadRef> pads;
    std::vector<std::string> notes;
};

/// A switching converter's switch node (SW, LX, PHASE, SW_NODE ...): high current but a fast edge, so its copper
/// is kept as small as the current allows and it never gets a plane.
bool isSwitchNode( const std::string& aNet )
{
    std::string n;

    for( char c : aNet )
        n += (char) std::toupper( (unsigned char) c );

    static const std::regex rx( R"((^|[/_\-.])(SW|SWN|LX|PH|PHASE|SW_?NODE|SW_?OUT)\d*\)?$)" );
    return std::regex_search( n, rx );
}

} // namespace


RouteResult RouteWithPours( const MDoc& aDoc, const RouteOptions& aOpts, const std::function<void( const Progress& )>& aProgress,
                            const std::function<void( Router* )>& aOnRouter )
{
    const PourOptions& po = aOpts.pours;
    const MSettings&   S = aDoc.settings;
    const int          L = (int) aDoc.copper.size();
    const double       rise = po.tempRise > 0 ? po.tempRise : 10;
    std::vector<std::string> log;

    auto layerIx = [&]( const std::string& n ) -> int
    {
        auto it = std::find( aDoc.copper.begin(), aDoc.copper.end(), n );
        return it == aDoc.copper.end() ? -1 : (int) ( it - aDoc.copper.begin() );
    };

    auto thick = [&]( int l )
    {
        for( const STACKUP_LAYER& sl : aDoc.stackup.layers )
        {
            if( sl.copper && sl.name == aDoc.copper[l] && sl.thickness > 0 && sl.thickness < 1 )
                return sl.thickness;
        }

        return 0.035;
    };

    RouteOptions base = aOpts;
    base.pours = PourOptions();
    base.pourVias.clear();

    if( L < 1 )
        return Route( aDoc, base, aProgress, aOnRouter );

    // ---- the pads of each net
    JsMap<std::string, std::vector<PadRef>> padsOf;

    for( const MCond& c : aDoc.netlist.conductors )
    {
        if( c.kind != MCond::PAD || !c.pad || c.net.empty() )
            continue;

        PadRef r;
        r.p = { c.pad->x, c.pad->y };
        r.w = c.pad->w;
        r.h = c.pad->h;
        r.rot = c.pad->rot;
        r.circle = c.pad->circle || c.pad->shape == "circle";
        r.tht = c.pad->type == "thru_hole";

        for( const std::string& n : c.layers )
        {
            const int l = layerIx( n );

            if( l >= 0 )
                r.layers.push_back( l );
        }

        if( !r.layers.empty() )
            padsOf.at( c.net ).push_back( r );
    }

    std::set<std::string> scope( aOpts.nets.begin(), aOpts.nets.end() );
    std::set<std::string> asked( po.nets.begin(), po.nets.end() );
    auto inScope = [&]( const std::string& n ) { return ( !aOpts.hasNets || scope.count( n ) ) && ( !po.hasNets || asked.count( n ) ); };

    // ---- the board's outline, and what is already poured on each layer
    Paths board;

    if( aDoc.hasOutline && aDoc.outline.size() >= 3 )
    {
        board = unite( Paths{ toPath( aDoc.outline ) } );
    }
    else
    {
        Box b{ INF, INF, -INF, -INF };

        for( auto& [n, list] : padsOf )
        {
            for( const PadRef& p : list )
            {
                b[0] = std::min( b[0], p.p[0] - p.w );
                b[1] = std::min( b[1], p.p[1] - p.h );
                b[2] = std::max( b[2], p.p[0] + p.w );
                b[3] = std::max( b[3], p.p[1] + p.h );
            }
        }

        if( b[0] < b[2] )
            board = Paths{ toPath( { { b[0] - 1, b[1] - 1 }, { b[2] + 1, b[1] - 1 }, { b[2] + 1, b[3] + 1 }, { b[0] - 1, b[3] + 1 } } ) };
    }

    const double boardArea = areaOf( board );
    std::vector<JsMap<std::string, Paths>> existing( L );   // per layer: net -> what its pours already cover
    std::vector<Paths>                     noPour( L );

    for( const MItem& it : aDoc.items )
    {
        if( it.kind != MItem::ZONE || it.zone.teardrop || it.zone.polygons.empty() )
            continue;

        Paths p;

        for( const std::vector<Pt>& q : it.zone.polygons )
            p.push_back( toPath( q ) );

        // the file's polygons: the first is the outline, the rest holes (even-odd, as the router reads them)
        p = Clipper2Lib::Union( p, Clipper2Lib::FillRule::EvenOdd );
        std::vector<int> layers;

        for( const std::string& n : it.zone.layers )
        {
            if( n == "*.Cu" )
            {
                for( int l = 0; l < L; l++ )
                    layers.push_back( l );
            }
            else if( n == "F&B.Cu" )
            {
                layers.push_back( 0 );

                if( L > 1 )
                    layers.push_back( L - 1 );
            }
            else if( layerIx( n ) >= 0 )
            {
                layers.push_back( layerIx( n ) );
            }
        }

        for( int l : layers )
        {
            if( it.zone.keepout )
            {
                if( it.zone.noPour )
                    noPour[l] = unite( noPour[l], p );
            }
            else
            {
                Paths& have = existing[l].at( it.zone.net );
                have = unite( have, p );
            }
        }
    }

    auto coveredBy = [&]( int l, const std::string& net )
    {
        const Paths* p = existing[l].get( net );
        return p ? areaOf( *p ) : 0.0;
    };

    auto othersOn = [&]( int l, const std::string& net )
    {
        double a = 0;

        for( auto& [n, p] : existing[l] )
        {
            if( n != net )
                a += areaOf( p );
        }

        return a;
    };

    // ---- the nets
    std::string ground;
    size_t      groundPads = 0;

    for( auto& [n, list] : padsOf )
    {
        if( isGroundName( n ) && inScope( n ) && list.size() >= 2 && list.size() > groundPads )
        {
            ground = n;
            groundPads = list.size();
        }
    }

    if( !po.ground )
        ground.clear();

    std::vector<NetPlanP> power;

    for( auto& [n, list] : padsOf )
    {
        if( n == ground || isGroundName( n ) || list.size() < 2 || !inScope( n ) )
            continue;

        const double* given = po.currents.get( n );

        if( !given && !isSupply( n ) && !( po.hasNets && asked.count( n ) ) )
            continue;

        NetPlanP np;
        np.net = n;
        np.role = "power";
        np.pads = list;
        np.switching = isSwitchNode( n );

        if( np.switching )
            np.notes.push_back( "switch node: kept on its pads' layer as small as its current allows, no plane" );

        const MNetclass nc = S.netclassOf( n );
        const double    classW = nc.hasTrack ? nc.track_width : S.trackWidth;
        np.clr = std::max( S.netClearance( n ), S.minClearance );
        np.viaD = nc.hasViaD ? nc.via_diameter : S.viaDiameter;
        np.viaDrill = nc.hasViaDrill ? nc.via_drill : S.viaDrill;

        if( given && *given > 0 )
        {
            np.amps = *given;
            np.source = "given";
        }
        else if( !nc.isDefault && classW >= 0.4 )
        {
            np.amps = Ipc2221Amps( classW * thick( 0 ), rise, false );
            np.source = "net class";
        }
        else
        {
            int big = 0;

            for( const PadRef& p : list )
                big += p.w * p.h >= 4 ? 1 : 0;

            if( big >= 2 )
            {
                np.amps = Ipc2221Amps( 1.0 * thick( 0 ), rise, false );
                np.source = "pads";
                np.notes.push_back( "no current given: sized for what a 1 mm track carries; give the current (Constraint Manager, or "
                                    "pours.currents) to size it" );
            }
        }

        const bool listed = po.hasNets && asked.count( n );

        if( !listed && !( np.amps >= po.minCurrent ) )
            continue;

        if( listed && np.amps <= 0 )
        {
            np.amps = po.minCurrent;
            np.source = np.source.empty() ? "minimum" : np.source;
        }

        int front = 0, back = 0;

        for( const PadRef& p : list )
        {
            if( p.tht )
                continue;

            front += std::count( p.layers.begin(), p.layers.end(), 0 ) ? 1 : 0;
            back += L > 1 && std::count( p.layers.begin(), p.layers.end(), L - 1 ) ? 1 : 0;
        }

        np.outer = back > front ? L - 1 : 0;
        np.width = std::max( { widthFor( np.amps, rise, thick( np.outer ), false ), classW, S.minTrackWidth } );
        np.width = std::round( np.width * 1000 ) / 1000;
        np.perVia = viaAmps( np.viaDrill, rise );
        power.push_back( std::move( np ) );
    }

    // switch nodes last: the plane goes to the supply with the most current that is not one
    jsSort( power.begin(), power.end(), []( const NetPlanP& a, const NetPlanP& b )
            { return a.switching != b.switching ? b.switching : a.amps > b.amps; } );

    if( ground.empty() && power.empty() )
    {
        RouteResult r = Route( aDoc, base, aProgress, aOnRouter );
        r.log.insert( r.log.begin(), "pours: no ground net and no supply that carries a high current: nothing poured" );
        return r;
    }

    // ---- layers
    std::vector<int> groundLayers;
    int              pplane = -1;

    if( L <= 2 )
    {
        for( int l = 0; l < L; l++ )
            groundLayers.push_back( l );
    }
    else
    {
        pplane = L - 2 > 1 ? L - 2 : -1;
        groundLayers = { 0, 1, L - 1 };
    }

    // a layer another net already planes (half the board or more) is never poured over; one this ground already pours
    // is left as it is
    auto planedByOther = [&]( int l, const std::string& net ) { return boardArea > 0 && othersOn( l, net ) >= 0.5 * boardArea; };

    if( pplane >= 0 && ( power.empty() || power[0].switching || planedByOther( pplane, power[0].net ) ) )
    {
        if( pplane >= 0 && !power.empty() )
            log.push_back( "pours: " + aDoc.copper[pplane] + " is already another net's plane: no supply plane there" );

        pplane = -1;
    }

    // the supplies' plane: the one with the most current has it whole, the others an island round their pads
    std::vector<std::pair<int, Paths>> islands;   // index into power, its area on the plane

    if( pplane >= 0 )
    {
        power[0].plane = pplane;
        power[0].wholePlane = true;

        for( size_t i = 1; i < power.size(); i++ )
        {
            if( power[i].switching )
                continue;

            Paths pads;

            for( const PadRef& p : power[i].pads )
                pads = unite( pads, padPaths( p, 0 ) );

            Paths hull;
            {
                // the convex hull of its pads, grown by 2 mm
                std::vector<Clipper2Lib::Point64> pts;

                for( const Path& q : pads )
                    pts.insert( pts.end(), q.begin(), q.end() );

                std::sort( pts.begin(), pts.end(), []( const auto& a, const auto& b ) { return a.x != b.x ? a.x < b.x : a.y < b.y; } );
                Path h;

                auto crossZ = []( const Clipper2Lib::Point64& o, const Clipper2Lib::Point64& a, const Clipper2Lib::Point64& b )
                { return (double) ( a.x - o.x ) * (double) ( b.y - o.y ) - (double) ( a.y - o.y ) * (double) ( b.x - o.x ); };

                for( int pass = 0; pass < 2; pass++ )
                {
                    const size_t start = h.size();

                    for( size_t k = 0; k < pts.size(); k++ )
                    {
                        const auto& q = pass ? pts[pts.size() - 1 - k] : pts[k];

                        while( h.size() >= start + 2 && crossZ( h[h.size() - 2], h.back(), q ) <= 0 )
                            h.pop_back();

                        h.push_back( q );
                    }

                    h.pop_back();
                }

                hull = h.size() >= 3 ? grow( Paths{ h }, 2.0 ) : Paths();
            }

            hull = Clipper2Lib::Intersect( hull, board, Clipper2Lib::FillRule::NonZero );

            if( hull.empty() )
                continue;

            bool clash = false;
            const double gap = power[i].clr + 0.5;

            for( const auto& [j, other] : islands )
                clash = clash || !Clipper2Lib::Intersect( grow( hull, gap ), other, Clipper2Lib::FillRule::NonZero ).empty();

            for( auto& [n, p] : existing[pplane] )
                clash = clash || ( n != power[i].net && !Clipper2Lib::Intersect( grow( hull, gap ), p, Clipper2Lib::FillRule::NonZero ).empty() );

            if( clash )
            {
                power[i].notes.push_back( "no room for an island on " + aDoc.copper[pplane] + ": routed as wide tracks and poured round them instead" );
                continue;
            }

            power[i].plane = pplane;
            islands.push_back( { (int) i, hull } );
        }
    }

    for( NetPlanP& np : power )
        np.tracks = np.plane < 0;

    // ---- 4. the supplies without a plane, routed first as wide tracks
    std::vector<RouteItem> first;
    RouteResult            phase1;
    bool                   haveFirst = false, stoppedEarly = false;
    JsMap<std::string, double> laidW;

    auto merge = [&]( RouteResult& r )
    {
        if( !haveFirst )
        {
            phase1 = r;
            haveFirst = true;
        }
        else
        {
            phase1.items.insert( phase1.items.end(), r.items.begin(), r.items.end() );
            phase1.segments += r.segments;
            phase1.vias += r.vias;
            phase1.length += r.length;
            phase1.ms += r.ms;
            phase1.log.insert( phase1.log.end(), r.log.begin(), r.log.end() );
            phase1.routed += r.routed;
            phase1.failed = r.failed;
        }

        first.insert( first.end(), r.items.begin(), r.items.end() );
        stoppedEarly = stoppedEarly || r.stopped == "stopped";
    };

    std::vector<std::string> wideNets;

    for( const NetPlanP& np : power )
    {
        if( np.tracks )
            wideNets.push_back( np.net );
    }

    std::unique_ptr<MDoc> m1;

    if( !wideNets.empty() )
    {
        // three tries, each on the board as the one before left it: on the pads' own layer without vias, then with vias
        // anywhere, then at half the width
        struct TRY
        {
            bool   vias;
            double scale;
            const char* what;
        };

        const TRY tries[3] = { { false, 1.0, "on its pads' layer" }, { true, 1.0, "with vias" }, { true, 0.5, "at half the width" } };
        std::vector<std::string> todo = wideNets;

        for( const TRY& t : tries )
        {
            if( todo.empty() || stoppedEarly )
                break;

            RouteOptions o = base;
            o.hasNets = true;
            o.nets = todo;
            o.order = todo;
            o.retryOpen = false;
            o.fenceOff = true;
            o.matchLengths = false;

            for( const std::string& n : todo )
            {
                const NetPlanP& np = *std::find_if( power.begin(), power.end(), [&]( const NetPlanP& p ) { return p.net == n; } );
                NetPlan&        plan = o.netOpts.at( n );
                plan.width = std::max( S.minTrackWidth, std::round( np.width * t.scale * 1000 ) / 1000 );

                if( !t.vias )
                {
                    plan.layers = { aDoc.copper[np.outer] };
                    plan.allowVias = false;
                }
            }

            RouteResult r = Route( m1 ? *m1 : aDoc, o, aProgress, aOnRouter );
            std::set<std::string> failedNets;

            for( const Failed& f : r.failed )
                failedNets.insert( f.net );

            for( const std::string& n : todo )
            {
                const NetPlanP& np = *std::find_if( power.begin(), power.end(), [&]( const NetPlanP& p ) { return p.net == n; } );
                const double    w = std::max( S.minTrackWidth, std::round( np.width * t.scale * 1000 ) / 1000 );
                bool            laidAny = false;

                for( const RouteItem& it : r.items )
                    laidAny = laidAny || it.net == n;

                if( laidAny )
                {
                    double* have = laidW.get( n );
                    laidW.set( n, have ? std::min( *have, w ) : w );
                }
            }

            log.push_back( "pours: " + std::to_string( todo.size() ) + " supplies routed first " + t.what + ": " + std::to_string( r.routed ) + " of "
                           + std::to_string( r.total ) + " connections" );
            merge( r );

            if( !m1 )
                m1 = CloneModel( aDoc );

            addTracks( *m1, r.items );
            todo.assign( failedNets.begin(), failedNets.end() );
        }

        for( NetPlanP& np : power )
        {
            if( !np.tracks )
                continue;

            const double* w = laidW.get( np.net );
            np.laid = w ? *w : 0;

            if( w && *w + 1e-9 < np.width )
                np.notes.push_back( "part of it could only be laid " + num( *w ) + " mm wide (it needs " + num( np.width )
                                    + " mm): its pour has to carry the rest; check the necks" );

            if( std::find( todo.begin(), todo.end(), np.net ) != todo.end() )
                np.notes.push_back( "some of its connections could not be laid wide: the main run routes them at its class width" );
        }
    }

    // ---- 3/4. the pours
    std::vector<PlannedPour> pours;
    std::vector<Paths>       taken( L );   // per layer, what the supplies pour (the ground keeps clear of it)
    const double             gClr = ground.empty() ? S.clearance : std::max( S.netClearance( ground ), S.minClearance );

    auto pourOf = [&]( const std::string& net, const std::string& role, int l, const Paths& area, double clr, int prio, int conn, double spoke )
    {
        for( auto& poly : outlinesOf( area ) )
        {
            // a sliver is not worth a zone
            Paths one;

            for( const auto& q : poly )
                one.push_back( toPath( q ) );

            if( areaOf( Clipper2Lib::Union( one, Clipper2Lib::FillRule::EvenOdd ) ) < 1.0 )
                continue;

            PlannedPour p;
            p.net = net;
            p.role = role;
            p.layer = aDoc.copper[l];
            p.polygons = poly;
            p.priority = prio;
            p.clearance = clr;
            p.minThickness = std::max( 0.25, S.minTrackWidth );
            p.thermalGap = 0.5;
            p.spokeWidth = std::max( spoke, S.minTrackWidth );
            p.padConnection = conn;
            pours.push_back( std::move( p ) );
        }
    };

    for( NetPlanP& np : power )
    {
        const double extra = np.switching ? 0.5 : std::clamp( np.width * 0.5, 0.5, 2.5 );
        std::vector<Paths> area( L );

        // round its tracks and vias (those routed first) on each layer they use
        for( const RouteItem& it : first )
        {
            if( it.net != np.net )
                continue;

            if( it.via )
            {
                for( int l = 0; l < L; l++ )
                    area[l] = unite( area[l], capsule( { it.x1, it.y1 }, { it.x1, it.y1 }, it.size / 2 + extra ) );
            }
            else if( layerIx( it.layer ) >= 0 )
            {
                Paths& a = area[layerIx( it.layer )];
                a = unite( a, capsule( { it.x1, it.y1 }, { it.x2, it.y2 }, it.width / 2 + extra ) );
            }
        }

        // round its pads, on each layer it is poured on (and on its pads' layer when it has a plane: the via arrays
        // down to the plane need copper of the net on both ends)
        for( int l = 0; l < L; l++ )
        {
            if( area[l].empty() && !( np.plane >= 0 && l == np.outer ) )
                continue;

            for( const PadRef& p : np.pads )
            {
                if( std::count( p.layers.begin(), p.layers.end(), l ) && ( !p.tht || !area[l].empty() ) )
                    area[l] = unite( area[l], padPaths( p, std::min( extra, 1.5 ) ) );
            }
        }

        // only the planned vias' layers keep a pour that touches nothing of the net: islands round vias on layers the
        // tracks never use are dropped (one via ring on a layer is not a pour)
        for( int l = 0; l < L; l++ )
        {
            if( area[l].empty() )
                continue;

            bool tracksHere = false;

            for( const RouteItem& it : first )
                tracksHere = tracksHere || ( it.net == np.net && !it.via && it.layer == aDoc.copper[l] );

            if( !tracksHere && !( np.plane >= 0 && l == np.outer ) )
            {
                area[l].clear();
                continue;
            }

            Paths a = Clipper2Lib::Intersect( area[l], board, Clipper2Lib::FillRule::NonZero );

            for( auto& [n, p] : existing[l] )
                a = n == np.net ? cut( a, p ) : cut( a, grow( p, np.clr ) );

            a = cut( a, noPour[l] );

            // the supplies poured before it (more current) keep their copper
            a = cut( a, grow( taken[l], np.clr ) );

            if( a.empty() )
                continue;

            taken[l] = unite( taken[l], a );
            pourOf( np.net, "power", l, a, np.clr, 2, 3, std::clamp( np.width / 2, 0.5, 3.0 ) );
            area[l] = a;
        }
    }

    // the supplies' plane
    if( pplane >= 0 )
    {
        Paths rest = board;

        for( auto& [n, p] : existing[pplane] )
            rest = cut( rest, grow( p, power[0].clr ) );

        rest = cut( rest, noPour[pplane] );

        for( const auto& [i, hull] : islands )
        {
            Paths isl = cut( hull, noPour[pplane] );

            for( auto& [n, p] : existing[pplane] )
                isl = cut( isl, grow( p, power[(size_t) i].clr ) );

            rest = cut( rest, grow( isl, std::max( power[(size_t) i].clr, power[0].clr ) ) );
            pourOf( power[(size_t) i].net, "power", pplane, isl, power[(size_t) i].clr, 2, 1, 0.5 );
            taken[pplane] = unite( taken[pplane], isl );
        }

        pourOf( power[0].net, "power", pplane, rest, power[0].clr, 1, 1, 0.5 );
        taken[pplane] = unite( taken[pplane], rest );
    }

    // the ground: every ground layer the net does not pour yet and no other net planes
    std::vector<std::string> groundOn;

    if( !ground.empty() )
    {
        for( int l : groundLayers )
        {
            if( boardArea > 0 && coveredBy( l, ground ) >= 0.5 * boardArea )
            {
                log.push_back( "pours: " + ground + " already pours " + aDoc.copper[l] );
                groundOn.push_back( aDoc.copper[l] );
                continue;
            }

            if( planedByOther( l, ground ) )
            {
                log.push_back( "pours: " + aDoc.copper[l] + " is already another net's plane: no " + ground + " pour there" );
                continue;
            }

            Paths a = board;

            for( auto& [n, p] : existing[l] )
                a = n == ground ? cut( a, p ) : cut( a, grow( p, gClr ) );

            a = cut( a, noPour[l] );
            a = cut( a, grow( taken[l], gClr ) );

            if( areaOf( a ) < 1 )
                continue;

            const size_t before = pours.size();
            pourOf( ground, "ground", l, a, gClr, 0, 1, 0.5 );

            if( pours.size() > before )
                groundOn.push_back( aDoc.copper[l] );
        }
    }

    // ---- 6. the vias: arrays where a current changes layer, stitching over every net poured on two layers
    std::vector<PourViaPlan> vias;
    JsMap<std::string, std::set<int>> pouredOn;

    for( const PlannedPour& p : pours )
        pouredOn.at( p.net ).insert( layerIx( p.layer ) );

    for( int l = 0; l < L; l++ )
    {
        for( auto& [n, pth] : existing[l] )
        {
            if( !n.empty() )
                pouredOn.at( n ).insert( l );
        }
    }

    if( po.stitch )
    {
        if( !ground.empty() && pouredOn.has( ground ) && pouredOn.at( ground ).size() >= 2 )
        {
            PourViaPlan v;
            v.net = ground;
            v.spacing = po.stitchSpacing > 0 ? po.stitchSpacing : 4;
            vias.push_back( v );
        }

        for( NetPlanP& np : power )
        {
            if( !pouredOn.has( np.net ) || pouredOn.at( np.net ).size() < 2 )
                continue;

            PourViaPlan v;
            v.net = np.net;
            v.spacing = np.tracks ? std::max( 2.0, np.viaD * 3 ) : 0;
            const int need = std::max( 1, std::min( 24, (int) std::ceil( np.amps / std::max( 1e-6, np.perVia ) ) ) );

            if( np.plane >= 0 )
            {
                // the pads the current enters by: power-sized pads, else the three largest
                std::vector<const PadRef*> sorted;

                for( const PadRef& p : np.pads )
                {
                    if( !p.tht && std::count( p.layers.begin(), p.layers.end(), np.outer ) )
                        sorted.push_back( &p );
                }

                std::stable_sort( sorted.begin(), sorted.end(), []( const PadRef* a, const PadRef* b ) { return a->w * a->h > b->w * b->h; } );
                size_t take = 0;

                for( const PadRef* p : sorted )
                    take += p->w * p->h >= 2 ? 1 : 0;

                take = std::min( sorted.size(), std::max<size_t>( take, 3 ) );

                for( size_t k = 0; k < take; k++ )
                {
                    v.pads.push_back( { sorted[k]->p, need } );
                    v.padR.push_back( std::hypot( sorted[k]->w, sorted[k]->h ) / 2 );
                }
            }

            // each via of its wide tracks: the rest of the array beside it
            for( const RouteItem& it : first )
            {
                if( it.net == np.net && it.via && need > 1 )
                {
                    v.pads.push_back( { Pt{ it.x1, it.y1 }, need - 1 } );
                    v.padR.push_back( it.size / 2 );
                }
            }

            if( v.spacing > 0 || !v.pads.empty() )
                vias.push_back( v );
        }
    }

    // ---- 5. everything else round the pours
    std::unique_ptr<MDoc> m2 = m1 ? std::move( m1 ) : CloneModel( aDoc );
    addZones( *m2, pours );

    RouteOptions o2 = base;
    o2.pourVias = vias;
    o2.zones = true;

    for( const NetPlanP& np : power )
    {
        NetPlan& plan = o2.netOpts.at( np.net );
        plan.width = std::max( plan.width, np.laid > 0 ? np.laid : np.width );
    }

    RouteResult out;

    if( stoppedEarly )
    {
        out = phase1;
        out.log.insert( out.log.begin(), log.begin(), log.end() );
        out.log.push_back( "pours: stopped before the pours were laid" );
        return out;
    }

    out = Route( *m2, o2, aProgress, aOnRouter );

    if( haveFirst )
    {
        out.items.insert( out.items.begin(), phase1.items.begin(), phase1.items.end() );
        out.segments += phase1.segments;
        out.vias += phase1.vias;
        out.length += phase1.length;
        out.ms += phase1.ms;
        out.total += phase1.routed;
        out.routed += phase1.routed;
        std::vector<std::string> l = phase1.log;
        l.insert( l.end(), out.log.begin(), out.log.end() );
        out.log = std::move( l );
    }

    out.log.insert( out.log.begin(), log.begin(), log.end() );
    out.pours = pours;

    // ---- the report, a line per net
    JsMap<std::string, PourNetReport> counted;

    for( const PourNetReport& r : out.pourNets )
        counted.set( r.net, r );

    std::vector<PourNetReport> reps;

    auto layersOf = [&]( const std::string& net )
    {
        std::vector<std::string> ls;

        for( const PlannedPour& p : pours )
        {
            if( p.net == net && std::find( ls.begin(), ls.end(), p.layer ) == ls.end() )
                ls.push_back( p.layer );
        }

        return ls;
    };

    if( !ground.empty() )
    {
        PourNetReport r;
        r.net = ground;
        r.role = "ground";
        r.layers = groundOn;

        if( const PourNetReport* c = counted.get( ground ) )
            r.stitchVias = c->stitchVias;

        if( groundOn.empty() )
            r.notes.push_back( "every layer it could take is already another net's plane" );

        reps.push_back( r );
    }

    for( const NetPlanP& np : power )
    {
        PourNetReport r;
        r.net = np.net;
        r.role = "power";
        r.source = np.source;
        r.current = np.amps;
        r.rise = rise;
        r.width = np.width;
        r.laidWidth = np.laid;
        r.viaAmps = np.perVia;
        r.layers = layersOf( np.net );

        if( np.plane >= 0 )
            r.plane = { aDoc.copper[np.plane] };

        r.notes = np.notes;

        if( const PourNetReport* c = counted.get( np.net ) )
        {
            r.viasPlaced = c->viasPlaced;
            r.viasWanted = c->viasWanted;
            r.stitchVias = c->stitchVias;

            if( c->viasPlaced < c->viasWanted )
                r.notes.push_back( std::to_string( c->viasPlaced ) + " of the " + std::to_string( c->viasWanted )
                                   + " vias its current needs where it changes layer found room" );
        }

        reps.push_back( r );
    }

    out.pourNets = reps;
    int zonesN = (int) pours.size();
    out.log.push_back( "pours: " + std::to_string( zonesN ) + " zones planned (" + ( ground.empty() ? std::string( "no ground" ) : ground )
                       + ", " + std::to_string( power.size() ) + " high-current supplies)" );
    return out;
}

void AddConstraintCurrents( const BOARD* aBoard, PourOptions& aPours )
{
    if( !aBoard )
        return;

    const wxString path = aBoard->GetDesignRulesPath();

    if( path.IsEmpty() || !wxFileName::FileExists( path ) )
        return;

    wxFFile  f( path, wxS( "rb" ) );
    wxString text;

    if( !f.IsOpened() || !f.ReadAll( &text, wxConvUTF8 ) )
        return;

    const CM::MODEL model = CM::PruneModel( CM::ReadModel( std::string( text.ToUTF8() ) ) );

    if( model.objects.empty() )
        return;

    for( const NETINFO_ITEM* ni : aBoard->GetNetInfo() )
    {
        if( !ni || ni->GetNetCode() <= 0 )
            continue;

        const std::string net( ni->GetNetname().ToUTF8() );

        if( aPours.currents.has( net ) )
            continue;

        if( const CM::OBJECT* o = CM::CurrentFor( const_cast<BOARD*>( aBoard ), model, net ) )
            aPours.currents.set( net, *o->current );
    }
}

} // namespace AR
} // namespace ANALYSIS
