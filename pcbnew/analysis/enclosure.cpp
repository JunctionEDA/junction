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

#include "enclosure.h"
#include "body_clearance.h"   // BodyParts

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>

#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <pad.h>
#include <geometry/shape_poly_set.h>

namespace ANALYSIS
{

namespace
{

using json = nlohmann::json;

constexpr double EPS = 0.01;   ///< how far a cut reaches past the face it opens, in mm
constexpr int    ROUND_ERROR = 10000;   ///< 0.01 mm: the most a rounded corner is off its arc

double      mmOf( long long v ) { return v / 1e6; }
int         iu( double mm ) { return (int) std::lround( mm * 1e6 ); }
std::string utf8( const wxString& s ) { return std::string( s.ToUTF8() ); }

std::string lower( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
    return s;
}

double round3( double v ) { return std::round( v * 1000 ) / 1000; }

struct SCREW
{
    const char* name;
    double      d, tap, clear, head, headH;
};

/// Metric machine and thread-forming screws in plastic: tap drill, clearance, socket head Ø and height.
const SCREW SCREWS[] = { { "M1.6", 1.6, 1.3, 1.8, 3.2, 1.6 }, { "M2", 2, 1.6, 2.4, 3.8, 2.0 },
                         { "M2.5", 2.5, 2.05, 2.9, 4.5, 2.5 }, { "M3", 3, 2.5, 3.4, 5.5, 3.0 },
                         { "M4", 4, 3.3, 4.5, 7.0, 4.0 },     { "M5", 5, 4.2, 5.5, 8.5, 5.0 } };

const double LENGTHS[] = { 4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 25, 28, 30, 35, 40, 45, 50, 55, 60 };

const SCREW* screwNamed( const std::string& n )
{
    for( const SCREW& s : SCREWS )
    {
        if( lower( n ) == lower( s.name ) )
            return &s;
    }

    return nullptr;
}

/// The biggest screw that passes the hole with 0.1 mm to spare.
const SCREW* screwFor( double drill )
{
    const SCREW* best = nullptr;

    for( const SCREW& s : SCREWS )
    {
        if( s.d + 0.1 <= drill + 1e-9 )
            best = &s;
    }

    return best;
}

std::vector<EPT> chainPts( const SHAPE_LINE_CHAIN& c )
{
    std::vector<EPT> out;

    for( int i = 0; i < c.PointCount(); i++ )
    {
        EPT p{ round3( mmOf( c.CPoint( i ).x ) ), round3( mmOf( c.CPoint( i ).y ) ) };

        if( out.empty() || std::hypot( p[0] - out.back()[0], p[1] - out.back()[1] ) > 1e-4 )
            out.push_back( p );
    }

    if( out.size() > 1 && std::hypot( out[0][0] - out.back()[0], out[0][1] - out.back()[1] ) <= 1e-4 )
        out.pop_back();

    return out;
}

std::vector<std::vector<EPT>> outlinesOf( const SHAPE_POLY_SET& s )
{
    std::vector<std::vector<EPT>> out;

    for( int i = 0; i < s.OutlineCount(); i++ )
    {
        std::vector<EPT> p = chainPts( s.COutline( i ) );

        if( p.size() >= 3 )
            out.push_back( p );
    }

    return out;
}

/// The outer contours only (an enclosure follows the board's outside, never a cutout inside it).
SHAPE_POLY_SET outerOnly( const SHAPE_POLY_SET& s )
{
    SHAPE_POLY_SET o;

    for( int i = 0; i < s.OutlineCount(); i++ )
        o.AddOutline( s.COutline( i ) );

    return o;
}

SHAPE_POLY_SET grown( const SHAPE_POLY_SET& s, double mm )
{
    SHAPE_POLY_SET g = s;

    if( std::fabs( mm ) > 1e-9 )
        g.Inflate( iu( mm ), CORNER_STRATEGY::ROUND_ALL_CORNERS, ROUND_ERROR, true );

    return g;
}

bool inside( const std::vector<std::vector<EPT>>& polys, const EPT& p )
{
    bool in = false;

    for( const std::vector<EPT>& poly : polys )
    {
        for( size_t i = 0, j = poly.size() - 1; i < poly.size(); j = i++ )
        {
            const EPT &a = poly[i], &b = poly[j];

            if( ( a[1] > p[1] ) != ( b[1] > p[1] )
                && p[0] < ( b[0] - a[0] ) * ( p[1] - a[1] ) / ( b[1] - a[1] ) + a[0] )
                in = !in;
        }
    }

    return in;
}

double segDist( const EPT& p, const EPT& a, const EPT& b )
{
    double dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    double t = l2 > 0 ? std::clamp( ( ( p[0] - a[0] ) * dx + ( p[1] - a[1] ) * dy ) / l2, 0.0, 1.0 ) : 0;
    return std::hypot( p[0] - a[0] - t * dx, p[1] - a[1] - t * dy );
}

ENCLOSURE_SHAPE prism( const std::vector<EPT>& pts, double z0, double z1,
                       const std::vector<std::vector<EPT>>& holes = {} )
{
    ENCLOSURE_SHAPE s;
    s.type = "prism";
    s.pts = pts;
    s.holes = holes;
    s.z0 = round3( z0 );
    s.z1 = round3( z1 );
    return s;
}

ENCLOSURE_SHAPE cylinder( double x, double y, double r, double z0, double z1 )
{
    ENCLOSURE_SHAPE s;
    s.type = "cylinder";
    s.x = round3( x );
    s.y = round3( y );
    s.r = round3( r );
    s.z0 = round3( z0 );
    s.z1 = round3( z1 );
    return s;
}

void addOps( ENCLOSURE_BODY& b, bool add, const std::string& role, const std::vector<std::vector<EPT>>& polys,
             double z0, double z1, const std::vector<std::vector<EPT>>& holes = {}, const std::string& ref = "" )
{
    for( const std::vector<EPT>& p : polys )
        b.ops.push_back( { add, role, ref, prism( p, z0, z1, holes ) } );
}

/// The holes a ring around each polygon of `outer` needs: the polygons of `inner` inside it.
void addRing( ENCLOSURE_BODY& b, bool add, const std::string& role, const SHAPE_POLY_SET& outer,
              const SHAPE_POLY_SET& inner, double z0, double z1 )
{
    std::vector<std::vector<EPT>> in = outlinesOf( inner );

    for( const std::vector<EPT>& o : outlinesOf( outer ) )
    {
        std::vector<std::vector<EPT>> holes;

        for( const std::vector<EPT>& h : in )
        {
            if( inside( { o }, h[0] ) )
                holes.push_back( h );
        }

        b.ops.push_back( { add, role, "", prism( o, z0, z1, holes ) } );
    }
}

std::string sideOf( const EPT& out )
{
    if( std::fabs( out[0] ) >= std::fabs( out[1] ) * 1.5 )
        return out[0] > 0 ? "right" : "left";

    if( std::fabs( out[1] ) >= std::fabs( out[0] ) * 1.5 )
        return out[1] > 0 ? "bottom" : "top";

    return "edge";
}

bool connectorLike( const std::string& ref )
{
    std::string pre;

    for( char c : ref )
    {
        if( !std::isalpha( (unsigned char) c ) )
            break;

        pre += (char) std::toupper( (unsigned char) c );
    }

    static const char* kinds[] = { "J", "P", "CN", "CON", "X", "USB", "SW", "BTN", "JP" };

    for( const char* k : kinds )
    {
        if( pre == k )
            return true;
    }

    return false;
}

} // namespace


ENCLOSURE_OPTIONS EnclosureOptions( const json& a )
{
    ENCLOSURE_OPTIONS o;

    if( !a.is_object() )
        return o;

    auto num = [&]( const char* key, double& v, double lo, double hi )
    {
        if( a.contains( key ) && a[key].is_number() )
            v = std::clamp( a[key].get<double>(), lo, hi );
    };

    auto flag = [&]( const char* key, bool& v )
    {
        if( a.contains( key ) && a[key].is_boolean() )
            v = a[key].get<bool>();
    };

    num( "wall", o.wall, 0.4, 20 );
    num( "floor", o.floor, 0.4, 20 );
    num( "gap", o.gap, 0, 20 );
    num( "topClearance", o.topClearance, 0, 100 );
    num( "bottomClearance", o.bottomClearance, 0, 100 );
    num( "minStandoff", o.minStandoff, 0.5, 100 );
    flag( "lip", o.lip );
    num( "lipHeight", o.lipHeight, 0.2, 20 );
    num( "lipClearance", o.lipClearance, 0, 2 );
    flag( "lidScrews", o.lidScrews );
    flag( "openings", o.openings );
    num( "openingClearance", o.openingClearance, 0, 10 );
    num( "edgeReach", o.edgeReach, 0, 20 );
    flag( "vents", o.vents );
    num( "ventWidth", o.ventWidth, 0.5, 20 );
    num( "ventPitch", o.ventPitch, 1, 50 );

    if( a.contains( "screw" ) && a["screw"].is_string() )
    {
        std::string s = a["screw"].get<std::string>();

        if( s == "auto" || screwNamed( s ) )
            o.screw = s == "auto" ? s : screwNamed( s )->name;
    }

    if( a.contains( "skip" ) && a["skip"].is_array() )
    {
        for( const json& r : a["skip"] )
        {
            if( r.is_string() )
                o.skip.insert( r.get<std::string>() );
        }
    }

    o.ventPitch = std::max( o.ventPitch, o.ventWidth + 0.8 );
    return o;
}


ENCLOSURE_PLAN PlanEnclosure( const BOARD* aBoard, const ENCLOSURE_OPTIONS& aOptions )
{
    ENCLOSURE_PLAN    plan;
    ENCLOSURE_OPTIONS o = aOptions;
    plan.options = o;

    if( !aBoard )
    {
        plan.error = "There is no board.";
        return plan;
    }

    const double t = mmOf( aBoard->GetDesignSettings().GetBoardThickness() );
    plan.thickness = round3( t );

    // ---- the board's outline: its outside contours, and the round holes drawn inside it
    SHAPE_POLY_SET drawn;

    if( !const_cast<BOARD*>( aBoard )->GetBoardPolygonOutlines( drawn, false ) || drawn.OutlineCount() == 0 )
    {
        plan.error = "The board has no closed outline on Edge.Cuts.";
        return plan;
    }

    SHAPE_POLY_SET boardPoly = outerOnly( drawn );
    plan.board = outlinesOf( boardPoly );

    if( plan.board.empty() )
    {
        plan.error = "The board has no closed outline on Edge.Cuts.";
        return plan;
    }

    // ---- mounting holes: the holes of mounting-hole footprints, and round holes of the outline
    auto addHole = [&]( const std::string& ref, double x, double y, double drill )
    {
        for( ENCLOSURE_HOLE& h : plan.holes )
        {
            if( std::hypot( h.x - x, h.y - y ) < 0.1 )
            {
                h.drill = std::max( h.drill, drill );

                if( h.ref.empty() )
                    h.ref = ref;

                return;
            }
        }

        ENCLOSURE_HOLE h;
        h.ref = ref;
        h.x = round3( x );
        h.y = round3( y );
        h.drill = round3( drill );
        plan.holes.push_back( h );
    };

    std::vector<const FOOTPRINT*> fps( aBoard->Footprints().begin(), aBoard->Footprints().end() );
    std::sort( fps.begin(), fps.end(),
               []( const FOOTPRINT* a, const FOOTPRINT* b ) { return a->GetReference().Cmp( b->GetReference() ) < 0; } );

    for( const FOOTPRINT* fp : fps )
    {
        std::string name = lower( utf8( fp->GetFPID().Format().wx_str() ) );

        if( name.find( "mountinghole" ) == std::string::npos && name.find( "mounting_hole" ) == std::string::npos
            && name.find( "mounting-hole" ) == std::string::npos )
            continue;

        for( const PAD* pad : fp->Pads() )
        {
            double drill = mmOf( std::min( pad->GetDrillSize().x, pad->GetDrillSize().y ) );

            if( drill >= 1.5 )
                addHole( utf8( fp->GetReference() ), mmOf( pad->GetPosition().x ), mmOf( pad->GetPosition().y ),
                         drill );
        }
    }

    for( int i = 0; i < drawn.OutlineCount(); i++ )
    {
        for( int k = 0; k < drawn.HoleCount( i ); k++ )
        {
            std::vector<EPT> h = chainPts( drawn.CHole( i, k ) );

            if( h.size() < 8 )
                continue;

            double cx = 0, cy = 0;

            for( const EPT& p : h )
            {
                cx += p[0];
                cy += p[1];
            }

            cx /= h.size();
            cy /= h.size();
            double rmin = 1e9, rmax = 0;

            for( const EPT& p : h )
            {
                double r = std::hypot( p[0] - cx, p[1] - cy );
                rmin = std::min( rmin, r );
                rmax = std::max( rmax, r );
            }

            if( rmax - rmin < 0.05 * rmax && 2 * rmax >= 1.5 && 2 * rmax <= 6.5 )
                addHole( "", cx, cy, 2 * ( rmin + rmax ) / 2 );
        }
    }

    // ---- the parts' bodies: the room above and below, and the parts at the edge
    struct PART_EXTENT
    {
        std::string      ref;
        bool             back = false;
        double           z0 = 1e9, z1 = -1e9;   ///< in the enclosure's frame (0 = back face)
        std::vector<EPT> corners;
    };

    std::vector<PART_EXTENT> parts;

    for( const BODY_PART& bp : BodyParts( aBoard, t ) )
    {
        PART_EXTENT pe;
        pe.ref = bp.ref;
        pe.back = bp.back;

        for( const BOX3& b : bp.boxes )
        {
            for( int sx = -1; sx <= 1; sx += 2 )
            {
                for( int sy = -1; sy <= 1; sy += 2 )
                {
                    for( int sz = -1; sz <= 1; sz += 2 )
                    {
                        double p[3];

                        for( int k = 0; k < 3; k++ )
                            p[k] = b.c[k] + sx * b.h[0] * b.ax[0][k] + sy * b.h[1] * b.ax[1][k]
                                   + sz * b.h[2] * b.ax[2][k];

                        pe.z0 = std::min( pe.z0, p[2] + t );
                        pe.z1 = std::max( pe.z1, p[2] + t );

                        if( sz < 0 )
                            pe.corners.push_back( { p[0], p[1] } );
                    }
                }
            }
        }

        if( pe.corners.empty() )
            continue;

        if( !pe.back && pe.z1 - t > plan.tallestTop )
        {
            plan.tallestTop = pe.z1 - t;
            plan.tallestTopRef = pe.ref;
        }

        if( pe.back && -pe.z0 > plan.tallestBottom )
        {
            plan.tallestBottom = -pe.z0;
            plan.tallestBottomRef = pe.ref;
        }

        parts.push_back( pe );
    }

    plan.tallestTop = round3( plan.tallestTop );
    plan.tallestBottom = round3( plan.tallestBottom );

    // ---- heights
    const double lipW = o.wall / 2;
    bool         lip = o.lip;

    if( lip && lipW + o.lipClearance > o.wall - 0.4 )
    {
        lip = false;
        plan.warnings.push_back( "The wall is too thin for a locating lip; the halves just meet." );
    }

    const double standoff = std::max( o.minStandoff, plan.tallestBottom + o.bottomClearance );
    plan.floorTop = round3( -standoff );
    plan.bottom = round3( -standoff - o.floor );
    plan.boardTop = plan.split = round3( t );
    double room = std::max( plan.tallestTop + o.topClearance, ( lip ? o.lipHeight + o.lipClearance : 0 ) + 1.0 );
    plan.ceiling = round3( t + room );
    plan.top = round3( plan.ceiling + o.floor );

    // ---- the walls
    SHAPE_POLY_SET innerPoly = grown( boardPoly, o.gap );
    SHAPE_POLY_SET outerPoly = grown( boardPoly, o.gap + o.wall );
    plan.inner = outlinesOf( innerPoly );
    plan.outer = outlinesOf( outerPoly );

    if( plan.inner.empty() || plan.outer.empty() )
    {
        plan.error = "The board's outline could not be offset.";
        return plan;
    }

    BOX2I bb = outerPoly.BBox();
    plan.minX = round3( mmOf( bb.GetLeft() ) );
    plan.minY = round3( mmOf( bb.GetTop() ) );
    plan.maxX = round3( mmOf( bb.GetRight() ) );
    plan.maxY = round3( mmOf( bb.GetBottom() ) );

    ENCLOSURE_BODY base{ "Base", {} }, lid{ "Lid", {} };
    addOps( base, true, "shell", plan.outer, plan.bottom, plan.split );
    addOps( base, false, "cavity", plan.inner, plan.floorTop, plan.split + EPS );

    if( lip )
        addRing( base, true, "lip", grown( boardPoly, o.gap + lipW ), innerPoly, plan.split - EPS,
                 plan.split + o.lipHeight );

    addOps( lid, true, "shell", plan.outer, plan.split, plan.top );
    addOps( lid, false, "cavity", plan.inner, plan.split - EPS, plan.ceiling );

    // ---- standoffs, lid posts and screws
    std::map<std::string, int> sizes;

    for( ENCLOSURE_HOLE& h : plan.holes )
    {
        const SCREW* s = o.screw == "auto" ? screwFor( h.drill ) : screwNamed( o.screw );

        if( s && s->d + 0.05 > h.drill )
        {
            plan.warnings.push_back( "The hole at " + ( h.ref.empty() ? std::string( "the outline" ) : h.ref )
                                     + " is too small for an " + s->name + " screw: it gets a plain standoff." );
            s = nullptr;
        }

        double pad = 2 * ( s ? s->d : h.drill ) + 1.2;
        h.standoff = round3( std::max( pad, ( s ? s->tap : 0 ) + 2.4 ) );

        if( s )
        {
            h.screw = s->name;
            h.tap = s->tap;
            h.clear = s->clear;
            h.head = s->head;
            h.headHeight = s->headH;
            sizes[s->name]++;
        }

        bool nearEdge = false;

        for( const std::vector<EPT>& poly : plan.board )
        {
            for( size_t i = 0; i < poly.size(); i++ )
            {
                if( segDist( { h.x, h.y }, poly[i], poly[( i + 1 ) % poly.size()] ) < h.standoff / 2 - o.gap )
                    nearEdge = true;
            }
        }

        base.ops.push_back( { true, "standoff", h.ref, cylinder( h.x, h.y, h.standoff / 2, plan.floorTop - EPS, 0 ) } );

        double tapDepth = 0;

        if( s )
        {
            tapDepth = std::min( standoff + o.floor - 0.6, 3 * s->d );
            base.ops.push_back( { false, "hole", h.ref, cylinder( h.x, h.y, s->tap / 2, -tapDepth, EPS ) } );
        }

        if( s && o.lidScrews )
        {
            h.post = round3( std::max( h.standoff, s->head + 1.6 ) );
            lid.ops.push_back( { true, "post", h.ref, cylinder( h.x, h.y, h.post / 2, plan.split, plan.ceiling + EPS ) } );

            if( nearEdge && lip )
                plan.warnings.push_back( "The post over " + ( h.ref.empty() ? std::string( "a hole" ) : h.ref )
                                         + " reaches the lip at the wall: the lid's rebate trims it." );
        }

        if( s )
        {
            // the screw's tip must bite at least one diameter into the standoff (as much of it as the tap hole
            // has) and stay 0.5 mm off the hole's floor.  Through the lid, the counterbore is deepened until the
            // longest standard screw that does both seats in it; without lid screws the head sits on the board.
            double engage = std::min( s->d, tapDepth - 0.5 );
            double seatMax = o.lidScrews ? plan.top - s->headH - 0.2 : plan.boardTop;
            double seatMin = o.lidScrews ? plan.boardTop + 1.0 : plan.boardTop;
            double best = 0, bestSeat = seatMax;

            for( double L : LENGTHS )
            {
                double seat = std::min( seatMax, L - engage );

                if( seat >= seatMin - 1e-9 && seat >= L - tapDepth + 0.5 - 1e-9 )
                {
                    best = L;
                    bestSeat = seat;
                }
            }

            h.length = best;
            h.seat = round3( bestSeat );

            if( best == 0 )
                plan.warnings.push_back( std::string( "No standard " ) + s->name + " screw fits the hole at "
                                         + ( h.ref.empty() ? std::string( "the outline" ) : h.ref )
                                         + ": raise Lowest standoff or the floor for a deeper tap hole." );
        }
    }

    if( lip )
        addRing( lid, false, "rebate", grown( boardPoly, o.gap + lipW + o.lipClearance ),
                 grown( boardPoly, o.gap - o.lipClearance ), plan.split - EPS,
                 plan.split + o.lipHeight + o.lipClearance );

    for( const ENCLOSURE_HOLE& h : plan.holes )
    {
        if( h.screw.empty() || !o.lidScrews )
            continue;

        lid.ops.push_back( { false, "hole", h.ref, cylinder( h.x, h.y, h.clear / 2, plan.split - EPS, plan.top + EPS ) } );
        lid.ops.push_back( { false, "counterbore", h.ref,
                             cylinder( h.x, h.y, ( h.head + 0.4 ) / 2, std::min( h.seat, plan.top - h.headHeight - 0.2 ),
                                       plan.top + EPS ) } );
    }

    if( !sizes.empty() )
    {
        plan.screwSize = std::max_element( sizes.begin(), sizes.end(),
                                           []( const auto& a, const auto& b ) { return a.second < b.second; } )
                                 ->first;

        for( const ENCLOSURE_HOLE& h : plan.holes )
        {
            if( h.screw == plan.screwSize )
                plan.screwLength = std::max( plan.screwLength, h.length );
        }
    }

    if( plan.holes.empty() )
        plan.warnings.push_back( "The board has no mounting holes: nothing holds it or the lid. Add MountingHole "
                                 "footprints, or glue the board to the floor." );

    // ---- openings in front of the parts at the edge
    std::vector<std::string> outside;

    if( o.openings )
    {
        for( const PART_EXTENT& pe : parts )
        {
            if( o.skip.count( pe.ref ) )
                continue;

            // a part with no corner on the board is not placed yet (or sits off the board on purpose): it
            // gets no opening
            if( std::none_of( pe.corners.begin(), pe.corners.end(),
                              [&]( const EPT& c ) { return inside( plan.board, c ); } ) )
            {
                outside.push_back( pe.ref );
                continue;
            }

            double best = 1e9;
            int    bp = -1, bs = -1;
            bool   over = false;

            for( const EPT& c : pe.corners )
            {
                bool   in = inside( plan.board, c );
                double d = 1e9;
                int    p = -1, s = -1;

                for( size_t k = 0; k < plan.board.size(); k++ )
                {
                    const std::vector<EPT>& poly = plan.board[k];

                    for( size_t i = 0; i < poly.size(); i++ )
                    {
                        double e = segDist( c, poly[i], poly[( i + 1 ) % poly.size()] );

                        if( e < d )
                        {
                            d = e;
                            p = (int) k;
                            s = (int) i;
                        }
                    }
                }

                double sd = in ? d : -d;
                over = over || !in;

                if( sd < best )
                {
                    best = sd;
                    bp = p;
                    bs = s;
                }
            }

            if( bp < 0 || best > o.edgeReach )
                continue;

            // a part over the edge always gets one; one just inside it only when it is a connector or a switch
            if( !over && !connectorLike( pe.ref ) )
                continue;

            const std::vector<EPT>& poly = plan.board[bp];
            EPT    a = poly[bs], b = poly[( bs + 1 ) % poly.size()];
            double len = std::hypot( b[0] - a[0], b[1] - a[1] );

            if( len < 1e-6 )
                continue;

            EPT u{ ( b[0] - a[0] ) / len, ( b[1] - a[1] ) / len }, n{ -u[1], u[0] };
            EPT mid{ ( a[0] + b[0] ) / 2 + n[0] * 0.05, ( a[1] + b[1] ) / 2 + n[1] * 0.05 };

            if( inside( plan.board, mid ) )
                n = { -n[0], -n[1] };

            double lo = 1e9, hi = -1e9;

            for( const EPT& c : pe.corners )
            {
                double s = ( c[0] - a[0] ) * u[0] + ( c[1] - a[1] ) * u[1];
                lo = std::min( lo, s );
                hi = std::max( hi, s );
            }

            const double c = o.openingClearance;
            ENCLOSURE_OPENING op;
            op.ref = pe.ref;
            op.along = { round3( u[0] ), round3( u[1] ) };
            op.out = { round3( n[0] ), round3( n[1] ) };
            op.side = sideOf( n );
            op.overhang = over;
            op.width = round3( hi - lo + 2 * c );
            op.x = round3( a[0] + u[0] * ( lo + hi ) / 2 );
            op.y = round3( a[1] + u[1] * ( lo + hi ) / 2 );
            op.z0 = round3( std::max( pe.z0 - c, plan.floorTop ) );
            op.z1 = round3( std::min( pe.z1 + c, plan.ceiling ) );

            // the cut: from just inside the board edge out through the wall
            double         back = 0.2, reach = o.gap + o.wall + 2;
            double         h0 = lo - c, h1 = hi + c;
            std::vector<EPT> r = { { a[0] + u[0] * h0 - n[0] * back, a[1] + u[1] * h0 - n[1] * back },
                                   { a[0] + u[0] * h1 - n[0] * back, a[1] + u[1] * h1 - n[1] * back },
                                   { a[0] + u[0] * h1 + n[0] * reach, a[1] + u[1] * h1 + n[1] * reach },
                                   { a[0] + u[0] * h0 + n[0] * reach, a[1] + u[1] * h0 + n[1] * reach } };

            for( EPT& q : r )
                q = { round3( q[0] ), round3( q[1] ) };

            if( op.z0 < plan.split - 1e-6 )
            {
                op.bodies.push_back( "Base" );
                base.ops.push_back( { false, "opening", pe.ref, prism( r, op.z0, op.z1 ) } );
            }

            if( op.z1 > plan.split + 1e-6 )
            {
                op.bodies.push_back( "Lid" );
                lid.ops.push_back( { false, "opening", pe.ref, prism( r, op.z0, op.z1 ) } );
            }

            plan.openings.push_back( op );
        }

        if( !outside.empty() )
        {
            std::string list;

            for( size_t i = 0; i < outside.size() && i < 6; i++ )
                list += ( i ? ", " : "" ) + outside[i];

            if( outside.size() > 6 )
                list += ", ...";

            plan.warnings.push_back( std::to_string( outside.size() ) + ( outside.size() == 1 ? " part sits" : " parts sit" )
                                     + " off the board (" + list + "): the case leaves no room or opening for "
                                     + ( outside.size() == 1 ? "it." : "them." ) );
        }
    }

    // ---- vents: slots in the lid's top, clear of the walls and the posts
    if( o.vents )
    {
        SHAPE_POLY_SET region = grown( boardPoly, o.gap - 3.0 );

        for( const ENCLOSURE_HOLE& h : plan.holes )
        {
            SHAPE_POLY_SET c;
            c.NewOutline();
            double r = std::max( h.post, h.standoff ) / 2 + 1.5;

            for( int k = 0; k < 32; k++ )
                c.Append( iu( h.x + r * std::cos( k * M_PI / 16 ) ), iu( h.y + r * std::sin( k * M_PI / 16 ) ) );

            region.BooleanSubtract( c );
        }

        BOX2I  rb = region.BBox();
        double w = o.ventWidth, pitch = o.ventPitch, step = 0.5, maxLen = 20, gapLen = 3, minLen = 5;
        double y0 = mmOf( rb.GetTop() ) + w / 2, y1 = mmOf( rb.GetBottom() ) - w / 2;
        double x0 = mmOf( rb.GetLeft() ), x1 = mmOf( rb.GetRight() );
        int    rows = std::max( 0, (int) std::floor( ( y1 - y0 ) / pitch ) + 1 );
        double yStart = ( y0 + y1 ) / 2 - ( rows - 1 ) * pitch / 2;

        auto fits = [&]( double xa, double xb, double y )
        {
            for( double x : { xa, xb } )
            {
                for( double yy : { y - w / 2, y + w / 2 } )
                {
                    if( !region.Contains( VECTOR2I( iu( x ), iu( yy ) ) ) )
                        return false;
                }
            }

            return true;
        };

        for( int row = 0; row < rows; row++ )
        {
            double y = yStart + row * pitch;
            double runStart = -1;

            auto flush = [&]( double xa, double xb )
            {
                double runLen = xb - xa;

                if( runLen < minLen )
                    return;

                int    n = std::max( 1, (int) std::ceil( ( runLen + gapLen ) / ( maxLen + gapLen ) ) );
                double len = ( runLen - ( n - 1 ) * gapLen ) / n;

                if( len < minLen )
                    return;

                for( int k = 0; k < n; k++ )
                {
                    double xs = xa + k * ( len + gapLen ), xe = xs + len;
                    std::vector<EPT> slot = { { round3( xs ), round3( y - w / 2 ) },
                                              { round3( xe ), round3( y - w / 2 ) },
                                              { round3( xe ), round3( y + w / 2 ) },
                                              { round3( xs ), round3( y + w / 2 ) } };
                    lid.ops.push_back( { false, "vent", "", prism( slot, plan.ceiling - EPS, plan.top + EPS ) } );
                    plan.vents++;
                }
            };

            for( double x = x0; x <= x1 + 1e-9; x += step )
            {
                bool ok = fits( x, x + step, y );

                if( ok && runStart < 0 )
                    runStart = x;
                else if( !ok && runStart >= 0 )
                {
                    flush( runStart, x );
                    runStart = -1;
                }
            }

            if( runStart >= 0 )
                flush( runStart, x1 );
        }
    }

    plan.bodies = { base, lid };
    plan.ok = true;
    return plan;
}


namespace
{

json ptsJson( const std::vector<EPT>& pts )
{
    json a = json::array();

    for( const EPT& p : pts )
        a.push_back( { p[0], p[1] } );

    return a;
}

json polysJson( const std::vector<std::vector<EPT>>& polys )
{
    json a = json::array();

    for( const std::vector<EPT>& p : polys )
        a.push_back( ptsJson( p ) );

    return a;
}

json shapeJson( const ENCLOSURE_SHAPE& s )
{
    if( s.type == "cylinder" )
        return { { "type", s.type }, { "x", s.x }, { "y", s.y }, { "r", s.r }, { "z0", s.z0 }, { "z1", s.z1 } };

    json j = { { "type", s.type }, { "pts", ptsJson( s.pts ) }, { "z0", s.z0 }, { "z1", s.z1 } };

    if( !s.holes.empty() )
        j["holes"] = polysJson( s.holes );

    return j;
}

} // namespace


json EnclosurePlanJson( const ENCLOSURE_PLAN& p, bool aWithRecipe )
{
    if( !p.ok )
        return { { "error", p.error } };

    const ENCLOSURE_OPTIONS& o = p.options;
    json                     skip = json::array();

    for( const std::string& s : o.skip )
        skip.push_back( s );

    json holes = json::array(), openings = json::array();

    for( const ENCLOSURE_HOLE& h : p.holes )
        holes.push_back( { { "ref", h.ref },         { "x", h.x },         { "y", h.y },
                           { "drill", h.drill },     { "screw", h.screw }, { "standoff", h.standoff },
                           { "post", round3( h.post ) }, { "tap", h.tap }, { "clearance", h.clear },
                           { "length", h.length }, { "seat", h.seat } } );

    for( const ENCLOSURE_OPENING& op : p.openings )
        openings.push_back( { { "ref", op.ref },       { "side", op.side },     { "x", op.x },
                              { "y", op.y },           { "along", { op.along[0], op.along[1] } },
                              { "out", { op.out[0], op.out[1] } },              { "width", op.width },
                              { "height", round3( op.z1 - op.z0 ) },            { "z0", op.z0 },
                              { "z1", op.z1 },         { "overhang", op.overhang }, { "bodies", op.bodies } } );

    json j = {
        { "frame", "x, y in board millimetres (Y down); z up, 0 at the board's back face (KiCad's STEP frame)" },
        { "options",
          { { "wall", o.wall },
            { "floor", o.floor },
            { "gap", o.gap },
            { "topClearance", o.topClearance },
            { "bottomClearance", o.bottomClearance },
            { "minStandoff", o.minStandoff },
            { "lip", o.lip },
            { "lipHeight", o.lipHeight },
            { "lipClearance", o.lipClearance },
            { "screw", o.screw },
            { "lidScrews", o.lidScrews },
            { "openings", o.openings },
            { "openingClearance", o.openingClearance },
            { "edgeReach", o.edgeReach },
            { "vents", o.vents },
            { "ventWidth", o.ventWidth },
            { "ventPitch", o.ventPitch },
            { "skip", skip } } },
        { "size", { round3( p.maxX - p.minX ), round3( p.maxY - p.minY ), round3( p.top - p.bottom ) } },
        { "bbox", { p.minX, p.minY, p.maxX, p.maxY } },
        { "thickness", p.thickness },
        { "z",
          { { "bottom", p.bottom },
            { "floorTop", p.floorTop },
            { "boardBottom", 0 },
            { "boardTop", p.boardTop },
            { "split", p.split },
            { "ceiling", p.ceiling },
            { "top", p.top } } },
        { "standoffHeight", round3( -p.floorTop ) },
        { "tallest",
          { { "top", p.tallestTop },
            { "topRef", p.tallestTopRef },
            { "bottom", p.tallestBottom },
            { "bottomRef", p.tallestBottomRef } } },
        { "board", polysJson( p.board ) },
        { "inner", polysJson( p.inner ) },
        { "outer", polysJson( p.outer ) },
        { "holes", holes },
        { "openings", openings },
        { "vents", p.vents },
        { "screws",
          { { "size", p.screwSize }, { "length", p.screwLength }, { "count", (int) p.holes.size() } } },
        { "warnings", p.warnings }
    };

    if( aWithRecipe )
    {
        json bodies = json::array();

        for( const ENCLOSURE_BODY& b : p.bodies )
        {
            json ops = json::array();

            for( const ENCLOSURE_OP& op : b.ops )
            {
                json e = { { "op", op.add ? "add" : "cut" }, { "role", op.role }, { "shape", shapeJson( op.shape ) } };

                if( !op.ref.empty() )
                    e["ref"] = op.ref;

                ops.push_back( e );
            }

            bodies.push_back( { { "name", b.name }, { "ops", ops } } );
        }

        j["bodies"] = bodies;
    }

    return j;
}


json EnclosureJson( const BOARD* aBoard, const json& aRequest )
{
    ENCLOSURE_OPTIONS o = EnclosureOptions( aRequest.value( "options", json::object() ) );
    return EnclosurePlanJson( PlanEnclosure( aBoard, o ), aRequest.value( "recipe", true ) );
}

} // namespace ANALYSIS
