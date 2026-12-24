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


#include "dfa.h"
#include "board_physics.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <regex>

#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <pad.h>
#include <pcb_field.h>
#include <pcb_shape.h>
#include <pcb_track.h>
#include <zone.h>
#include <convert_shape_list_to_polygon.h>
#include <geometry/shape_poly_set.h>

namespace ANALYSIS
{

static double mmOf( int v )
{
    return v / 1e6;
}


static double segDist( const PT& a, const PT& b, const PT& p )
{
    double dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    double t = l2 ? std::max( 0.0, std::min( 1.0, ( ( p.x - a.x ) * dx + ( p.y - a.y ) * dy ) / l2 ) ) : 0;
    return std::hypot( a.x + t * dx - p.x, a.y + t * dy - p.y );
}


static int sgn( double v )
{
    return ( v > 0 ) - ( v < 0 );
}


static bool crosses( const PT& a, const PT& b, const PT& c, const PT& d )
{
    auto o = []( const PT& p, const PT& q, const PT& r )
    {
        return sgn( ( q.x - p.x ) * ( r.y - p.y ) - ( q.y - p.y ) * ( r.x - p.x ) );
    };

    return o( a, b, c ) != o( a, b, d ) && o( c, d, a ) != o( c, d, b );
}


/// pcb-tools hit.ts pointInPoly: even-odd ray cast.
static bool pointInPoly( const RING& P, double x, double y )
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


struct GAP
{
    double d = std::numeric_limits<double>::infinity();
    PT     at;
    bool   crosses = false;
};


/// The shortest distance between two closed polylines' edges, and whether any edges cross.
static GAP polyGap( const RING& p, const RING& q )
{
    GAP g;

    if( !p.empty() )
        g.at = p[0];

    for( size_t i = 0; i < p.size(); i++ )
    {
        const PT& a = p[i];
        const PT& b = p[( i + 1 ) % p.size()];

        for( size_t j = 0; j < q.size(); j++ )
        {
            const PT& c = q[j];
            const PT& e = q[( j + 1 ) % q.size()];

            if( !g.crosses && crosses( a, b, c, e ) )
                g.crosses = true;

            double v = segDist( a, b, c );

            if( v < g.d )
            {
                g.d = v;
                g.at = c;
            }

            v = segDist( c, e, a );

            if( v < g.d )
            {
                g.d = v;
                g.at = a;
            }
        }
    }

    return g;
}


static RING ringOf( const SHAPE_LINE_CHAIN& c )
{
    RING r;

    for( int k = 0; k < c.PointCount(); k++ )
        r.push_back( { mmOf( c.CPoint( k ).x ), mmOf( c.CPoint( k ).y ) } );

    return r;
}


static double ringArea( const RING& r )
{
    double a = 0;

    for( size_t i = 0; i < r.size(); i++ )
    {
        const PT& p = r[i];
        const PT& q = r[( i + 1 ) % r.size()];
        a += p.x * q.y - q.x * p.y;
    }

    return a / 2;
}


static std::string kiid( const BOARD_ITEM* aItem )
{
    return aItem->m_Uuid.AsStdString();
}


static std::string fixed( double v, int n )
{
    char buf[64];
    snprintf( buf, sizeof buf, "%.*f", n, v );
    return buf;
}


static bool isFiducial( const FOOTPRINT* fp )
{
    static const std::regex fid( "fiducial", std::regex::icase );
    static const std::regex ref( "^FID\\d*$", std::regex::icase );
    std::string name = fp->GetFPID().Format().c_str();
    return std::regex_search( name, fid )
           || std::regex_search( fp->GetReference().ToStdString(), ref );
}


static bool isSmd( const PAD* p )
{
    return p->GetAttribute() == PAD_ATTRIB::SMD;
}


static PCB_LAYER_ID copperOf( const PAD* p )
{
    for( PCB_LAYER_ID l : p->GetLayerSet().CuStack() )
        return l;

    return F_Cu;
}


/// DRC_ENGINE::EvalZoneConnection as dfa.ts reads it: the pad's override, its footprint's, else the zone's; a
/// through-hole-only thermal is solid for an SMD pad.
static bool solidJoin( const PAD* aPad, const FOOTPRINT* aFp, const ZONE* aZone )
{
    ZONE_CONNECTION c = aPad->GetLocalZoneConnection( F_Cu );

    if( c == ZONE_CONNECTION::INHERITED )
        c = aFp->GetLocalZoneConnection();

    if( c == ZONE_CONNECTION::INHERITED )
        c = aZone->GetPadConnection();

    if( c == ZONE_CONNECTION::THT_THERMAL )
        return !( aPad->GetAttribute() == PAD_ATTRIB::PTH || aPad->GetAttribute() == PAD_ATTRIB::NPTH );

    return c == ZONE_CONNECTION::FULL;
}


std::vector<DFA_FINDING> DfaFindings( const PHYSICS& aPhys, const DFA_OPTIONS& opt )
{
    std::vector<DFA_FINDING> out;
    const BOARD*             board = aPhys.board;

    if( !board )
        throw ANALYSIS_ERROR( "The assembly checks read the board itself." );

    std::vector<const FOOTPRINT*> fps( board->Footprints().begin(), board->Footprints().end() );
    std::vector<const FOOTPRINT*> placed;

    for( const FOOTPRINT* fp : fps )
    {
        if( !fp->IsBoardOnly() && !fp->IsDNP() && !isFiducial( fp ) )
            placed.push_back( fp );
    }

    auto refOf = []( const FOOTPRINT* fp ) { return fp->GetReference().ToStdString(); };
    auto nameOf = []( const FOOTPRINT* fp ) { return std::string( fp->GetFPID().Format().c_str() ); };
    auto refOrName = [&]( const FOOTPRINT* fp ) { return refOf( fp ).empty() ? nameOf( fp ) : refOf( fp ); };

    // ---- parts too close to the board edge
    bool hasEdges = false;

    for( const BOARD_ITEM* d : board->Drawings() )
    {
        if( d->GetLayer() == Edge_Cuts )
            hasEdges = true;
    }

    for( const FOOTPRINT* fp : fps )
    {
        for( const BOARD_ITEM* g : fp->GraphicalItems() )
        {
            if( g->GetLayer() == Edge_Cuts )
                hasEdges = true;
        }
    }

    const RING* outline = nullptr;
    double      bestA = 0;

    if( hasEdges )
    {
        for( const RING& r : aPhys.outline )
        {
            double a = std::abs( ringArea( r ) );

            if( a > bestA )
            {
                bestA = a;
                outline = &r;
            }
        }
    }

    if( opt.partToEdge > 0 && outline && outline->size() > 2 )
    {
        for( const FOOTPRINT* fp : placed )
        {
            if( fp->Pads().empty() )
                continue;

            PCB_LAYER_ID      side = fp->GetLayer() == B_Cu ? B_CrtYd : F_CrtYd;
            // The courtyard as drawn (pcb-tools courtyards(): its lines chained 0.02 mm apart). Not
            // GetCourtyard(), which KiCad shrinks by its 0.005 mm polygon error so touching courtyards pass DRC.
            std::vector<PCB_SHAPE*> shapes;

            for( BOARD_ITEM* item : fp->GraphicalItems() )
            {
                if( item->GetLayer() == side && item->Type() == PCB_SHAPE_T )
                    shapes.push_back( static_cast<PCB_SHAPE*>( item ) );
            }

            SHAPE_POLY_SET    cy;
            std::vector<RING> polys;

            if( !shapes.empty() )
                ConvertOutlineToPolygon( shapes, cy, pcbIUScale.mmToIU( 0.005 ), pcbIUScale.mmToIU( 0.02 ), true,
                                         nullptr );

            for( int i = 0; i < cy.OutlineCount(); i++ )
                polys.push_back( ringOf( cy.COutline( i ) ) );

            if( polys.empty() )
            {
                double x0 = 1e300, y0 = 1e300, x1 = -1e300, y1 = -1e300;

                for( const PAD* p : fp->Pads() )
                {
                    VECTOR2I sz = p->GetSize( p->GetPrincipalLayer() );
                    double   r = std::max( mmOf( sz.x ), mmOf( sz.y ) ) / 2;
                    double   px = mmOf( p->GetPosition().x ), py = mmOf( p->GetPosition().y );
                    x0 = std::min( x0, px - r );
                    y0 = std::min( y0, py - r );
                    x1 = std::max( x1, px + r );
                    y1 = std::max( y1, py + r );
                }

                polys.push_back( { { x0, y0 }, { x1, y0 }, { x1, y1 }, { x0, y1 } } );
            }

            bool hasBest = false, crossing = false;
            GAP  best;

            for( const RING& poly : polys )
            {
                GAP  g = polyGap( poly, *outline );
                bool outside = std::any_of( poly.begin(), poly.end(),
                                            [&]( const PT& p ) { return !pointInPoly( *outline, p.x, p.y ); } );

                // A courtyard that reaches the edge (touching, d ~ 0) is an overhang too: the vertex ray cast
                // is unstable for points on the edge, so decide it by distance.
                if( g.crosses || outside || g.d < 1e-6 )
                {
                    crossing = true;
                    break;
                }

                if( !hasBest || g.d < best.d )
                {
                    best = g;
                    hasBest = true;
                }
            }

            if( crossing || !hasBest || best.d >= opt.partToEdge - 1e-6 )
                continue;

            DFA_FINDING f;
            f.code = "part_to_edge";
            f.severity = "warning";
            f.ref = refOf( fp );
            f.ids = { kiid( fp ) };
            f.x = best.at.x;
            f.y = best.at.y;
            f.message = refOrName( fp ) + " is " + fixed( best.d, 2 ) + " mm from the board edge (the assembler wants "
                        + fixed( opt.partToEdge, 2 ) + " mm): move it in, or add rails to the panel";
            out.push_back( f );
        }
    }

    // ---- vias in SMD pads
    if( opt.viaInPad )
    {
        struct VIA_AT
        {
            std::string  id;
            double       x, y, r;
            PCB_LAYER_ID top, bottom;
            bool         filled;
        };

        std::vector<VIA_AT> vias;

        for( const PCB_TRACK* t : board->Tracks() )
        {
            if( t->Type() != PCB_VIA_T )
                continue;

            const PCB_VIA*   v = static_cast<const PCB_VIA*>( t );
            const PADSTACK&  ps = v->Padstack();
            bool filled = ps.Drill().is_filled.value_or( false ) || ps.Drill().is_capped.value_or( false );
            vias.push_back( { kiid( v ), mmOf( v->GetPosition().x ), mmOf( v->GetPosition().y ),
                              mmOf( v->GetDrillValue() ) / 2, v->TopLayer(), v->BottomLayer(), filled } );
        }

        int maxError = board->GetDesignSettings().m_MaxError;

        for( const FOOTPRINT* fp : fps )
        {
            std::vector<std::string> thermal;
            double                   tx = 0, ty = 0;

            for( const PAD* p : fp->Pads() )
            {
                if( !isSmd( p ) )
                    continue;

                PCB_LAYER_ID layer = copperOf( p );
                VECTOR2I     sz = p->GetSize( layer );
                double       w = mmOf( sz.x ), h = mmOf( sz.y );
                double       px = mmOf( p->GetPosition().x ), py = mmOf( p->GetPosition().y );
                bool         big = std::min( w, h ) >= 1.0;   // an exposed / thermal pad: vias there are meant to be
                RING         poly;

                for( const VIA_AT& v : vias )
                {
                    if( v.filled )
                        continue;

                    bool onLayer = layer == v.top || layer == v.bottom || ( v.top == F_Cu && v.bottom == B_Cu );

                    if( !onLayer || std::hypot( v.x - px, v.y - py ) > std::max( w, h ) + v.r )
                        continue;

                    if( poly.empty() )
                    {
                        SHAPE_POLY_SET s;
                        p->TransformShapeToPolygon( s, layer, 0, maxError, ERROR_INSIDE );

                        if( s.OutlineCount() )
                            poly = ringOf( s.COutline( 0 ) );
                    }

                    if( poly.size() < 3 )
                        continue;

                    bool inside = pointInPoly( poly, v.x, v.y );

                    if( !inside )
                    {
                        double d = 1e300;

                        for( size_t i = 0; i < poly.size(); i++ )
                            d = std::min( d, segDist( poly[i], poly[( i + 1 ) % poly.size()], { v.x, v.y } ) );

                        inside = d < v.r;
                    }

                    if( !inside )
                        continue;

                    if( big )
                    {
                        thermal.push_back( v.id );
                        tx = v.x;
                        ty = v.y;
                        continue;
                    }

                    std::string num = p->GetNumber().ToStdString();
                    DFA_FINDING f;
                    f.code = "via_in_pad";
                    f.severity = "warning";
                    f.ref = refOf( fp );
                    f.ids = { v.id, kiid( fp ) };
                    f.x = v.x;
                    f.y = v.y;
                    f.message = "Via in " + refOrName( fp ) + " pad " + ( num.empty() ? "(unnamed)" : num )
                                + ": solder wicks into the open hole. Move the via off the pad, or order filled and "
                                  "capped vias";
                    out.push_back( f );
                }
            }

            if( !thermal.empty() )
            {
                DFA_FINDING f;
                f.code = "via_in_pad";
                f.severity = "info";
                f.ref = refOf( fp );
                f.ids = thermal;
                f.ids.push_back( kiid( fp ) );
                f.x = tx;
                f.y = ty;
                f.message = std::to_string( thermal.size() ) + " via" + ( thermal.size() == 1 ? "" : "s" ) + " in "
                            + refOrName( fp )
                            + "'s thermal pad: right for heat, but ask for them tented or plugged so the solder under "
                              "the part does not drain away";
                out.push_back( f );
            }
        }
    }

    // ---- tombstoning: one end of a small two-pad part in a solid pour, the other not
    if( opt.tombstone )
    {
        struct POUR
        {
            const ZONE* zone;
            std::string net;
            RING        pts;
        };

        std::vector<POUR> zones;

        for( const ZONE* z : board->Zones() )
        {
            if( z->GetIsRuleArea() || z->GetNetCode() <= 0 || !z->Outline()->OutlineCount() )
                continue;

            POUR p{ z, z->GetNetname().ToStdString(), ringOf( z->Outline()->COutline( 0 ) ) };

            if( p.pts.size() > 2 )
                zones.push_back( std::move( p ) );
        }

        struct TOMB
        {
            std::vector<std::string> refs, ids;
            double                   x = 0, y = 0;
        };

        std::vector<std::pair<std::string, TOMB>> tomb;

        if( !zones.empty() )
        {
            for( const FOOTPRINT* fp : placed )
            {
                std::vector<const PAD*> pads( fp->Pads().begin(), fp->Pads().end() );

                if( pads.size() != 2 )
                    continue;

                bool isSmall = true;

                for( const PAD* p : pads )
                {
                    VECTOR2I sz = p->GetSize( copperOf( p ) );

                    if( !isSmd( p ) || mmOf( sz.x ) * mmOf( sz.y ) > 0.5 )
                        isSmall = false;   // 0402 and smaller: larger parts carry enough paste
                }

                if( !isSmall )
                    continue;

                bool solid[2];

                for( int k = 0; k < 2; k++ )
                {
                    const PAD*   p = pads[k];
                    std::string  net = p->GetNetCode() > 0 ? p->GetNetname().ToStdString() : std::string();
                    PCB_LAYER_ID layer = copperOf( p );
                    double       px = mmOf( p->GetPosition().x ), py = mmOf( p->GetPosition().y );
                    solid[k] = false;

                    if( net.empty() )
                        continue;

                    for( const POUR& z : zones )
                    {
                        if( z.net == net && z.zone->GetLayerSet().Contains( layer ) && pointInPoly( z.pts, px, py )
                            && solidJoin( p, fp, z.zone ) )
                        {
                            solid[k] = true;
                            break;
                        }
                    }
                }

                if( solid[0] == solid[1] )
                    continue;

                const PAD*  hot = pads[solid[0] ? 0 : 1];
                std::string net = hot->GetNetname().ToStdString();
                auto        it = std::find_if( tomb.begin(), tomb.end(), [&]( auto& e ) { return e.first == net; } );

                if( it == tomb.end() )
                {
                    TOMB t;
                    t.x = mmOf( hot->GetPosition().x );
                    t.y = mmOf( hot->GetPosition().y );
                    tomb.emplace_back( net, t );
                    it = tomb.end() - 1;
                }

                it->second.refs.push_back( refOrName( fp ) );
                it->second.ids.push_back( kiid( fp ) );
            }
        }

        for( const auto& [net, g] : tomb )
        {
            std::string list;
            size_t      n = std::min<size_t>( g.refs.size(), g.refs.size() > 8 ? 8 : g.refs.size() );

            for( size_t i = 0; i < n; i++ )
                list += ( i ? ", " : "" ) + g.refs[i];

            if( g.refs.size() > 8 )
                list += " and " + std::to_string( g.refs.size() - 8 ) + " more";

            DFA_FINDING f;
            f.code = "tombstone";
            f.severity = "warning";
            f.ref = g.refs[0];
            f.ids = g.ids;
            f.x = g.x;
            f.y = g.y;
            f.message = ( g.refs.size() == 1 ? list + " has"
                                             : std::to_string( g.refs.size() ) + " small parts (" + list + ") have" )
                        + " one pad solidly joined to the " + net
                        + " pour and the other not: they may tombstone in reflow. Use thermal reliefs on those pads";
            out.push_back( f );
        }
    }

    // ---- fiducials and two-sided assembly
    auto hasSmd = []( const FOOTPRINT* fp )
    {
        return std::any_of( fp->Pads().begin(), fp->Pads().end(), []( const PAD* p ) { return isSmd( p ); } );
    };

    std::vector<const FOOTPRINT*> sideF, sideB;

    for( const FOOTPRINT* fp : placed )
    {
        if( hasSmd( fp ) )
            ( fp->GetLayer() == B_Cu ? sideB : sideF ).push_back( fp );
    }

    if( opt.fiducials )
    {
        for( int s = 0; s < 2; s++ )
        {
            const std::vector<const FOOTPRINT*>& side = s == 0 ? sideF : sideB;

            if( side.empty() )
                continue;

            std::vector<std::string> fids;

            for( const FOOTPRINT* fp : fps )
            {
                if( isFiducial( fp ) && ( fp->GetLayer() == B_Cu ) == ( s == 1 ) )
                    fids.push_back( kiid( fp ) );
            }

            if( fids.size() >= 2 )
                continue;

            DFA_FINDING f;
            f.code = "no_fiducials";
            f.severity = "info";
            f.ids = fids;
            f.x = mmOf( side[0]->GetPosition().x );
            f.y = mmOf( side[0]->GetPosition().y );
            f.message = std::string( s == 0 ? "Top" : "Bottom" ) + " side has SMD parts and "
                        + ( fids.empty() ? "no fiducials" : "only one fiducial" )
                        + ". Add two or three (Fiducial footprints) if this board is assembled on its own; panels "
                          "usually carry them on the rails";
            out.push_back( f );
        }
    }

    if( opt.twoSided && !sideF.empty() && !sideB.empty() )
    {
        DFA_FINDING f;
        f.code = "two_sided";
        f.severity = "info";

        for( const FOOTPRINT* fp : sideB )
            f.ids.push_back( kiid( fp ) );

        f.x = mmOf( sideB[0]->GetPosition().x );
        f.y = mmOf( sideB[0]->GetPosition().y );
        f.message = "SMD parts on both sides (" + std::to_string( sideB.size() )
                    + " on the bottom): assembly needs a second pass, which most assemblers charge extra for. Move "
                      "them to the top if you can";
        out.push_back( f );
    }

    // ---- printed electronics: crossings without a dielectric patch between the inks
    if( opt.printed )
    {
        for( const CROSSING& c : Crossovers( board, *opt.printed ) )
        {
            if( c.covered )
                continue;

            DFA_FINDING f;
            f.code = "crossover_dielectric";
            f.severity = "error";
            f.ids = { c.ids[0], c.ids[1] };
            f.x = c.x;
            f.y = c.y;
            f.message = ( c.nets[0].empty() ? std::string( "(no net)" ) : c.nets[0] ) + " on " + c.layers[0]
                        + " crosses " + ( c.nets[1].empty() ? std::string( "(no net)" ) : c.nets[1] ) + " on "
                        + c.layers[1] + " with no dielectric on " + opt.printed->layer + " under it ("
                        + ToFixed( 2 * c.half, 2 )
                        + " mm square needed): add a patch (Tools > Printed Electronics > Add Dielectric Patches)";
            out.push_back( f );
        }
    }

    return out;
}

} // namespace ANALYSIS
