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

#include "layout_candidates.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>

#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <netclass.h>
#include <netinfo.h>
#include <pad.h>
#include <project/net_settings.h>

#include "analysis_job.h"
#include "board_physics.h"
#include "printed.h"   // ToFixed

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

using P2 = std::array<double, 2>;

const double PI = 3.14159265358979323846;


double r2( double v )
{
    return std::round( v * 100 ) / 100;
}


/// KiCad's RotatePoint about the origin (Y down, a positive angle turns the part anticlockwise on screen).
P2 rot( const P2& p, double aDeg )
{
    double a = aDeg * PI / 180, c = std::cos( a ), s = std::sin( a );
    return { p[0] * c + p[1] * s, -p[0] * s + p[1] * c };
}


struct PART
{
    std::string     ref, id;
    P2              pos{};
    double          rotDeg = 0;
    bool            back = false;
    std::vector<P2> box;   ///< four corners, board frame
    std::vector<std::pair<int, P2>> pads;   ///< net code, position
};


/// Where a point of a footprint goes when the footprint is flipped (left to right, about its origin), turned to aRot
/// and moved to aTo: what FOOTPRINT::Flip, SetOrientationDegrees and SetPosition do, in that order.
P2 moved( const P2& p, const PART& f, const P2& aTo, double aRot, bool aFlip )
{
    P2 rel = { p[0] - f.pos[0], p[1] - f.pos[1] };

    if( aFlip )
    {
        rel[0] = -rel[0];
        rel = rot( rel, aRot + f.rotDeg );
    }
    else
    {
        rel = rot( rel, aRot - f.rotDeg );
    }

    return { aTo[0] + rel[0], aTo[1] + rel[1] };
}


bool segmentsCross( const P2& a, const P2& b, const P2& c, const P2& d )
{
    auto orient = []( const P2& p, const P2& q, const P2& r )
    {
        return ( q[0] - p[0] ) * ( r[1] - p[1] ) - ( q[1] - p[1] ) * ( r[0] - p[0] );
    };

    const double eps = 1e-9;
    double       o1 = orient( a, b, c ), o2 = orient( a, b, d ), o3 = orient( c, d, a ), o4 = orient( c, d, b );

    // a proper crossing only: lines that share an end (two connections of one pad) do not cross
    return ( ( o1 > eps && o2 < -eps ) || ( o1 < -eps && o2 > eps ) ) && ( ( o3 > eps && o4 < -eps ) || ( o3 < -eps && o4 > eps ) );
}


/// Two convex quads overlap by more than a touch (separating axes).
bool quadsOverlap( const std::vector<P2>& a, const std::vector<P2>& b )
{
    const double slack = 0.01;

    for( int pass = 0; pass < 2; pass++ )
    {
        const std::vector<P2>& q = pass ? b : a;

        for( size_t i = 0; i < q.size(); i++ )
        {
            const P2& p0 = q[i];
            const P2& p1 = q[( i + 1 ) % q.size()];
            double    nx = p1[1] - p0[1], ny = p0[0] - p1[0];
            double    len = std::sqrt( nx * nx + ny * ny );

            if( len < 1e-9 )
                continue;

            nx /= len;
            ny /= len;
            double amin = 1e300, amax = -1e300, bmin = 1e300, bmax = -1e300;

            for( const P2& p : a )
            {
                double v = p[0] * nx + p[1] * ny;
                amin = std::min( amin, v );
                amax = std::max( amax, v );
            }

            for( const P2& p : b )
            {
                double v = p[0] * nx + p[1] * ny;
                bmin = std::min( bmin, v );
                bmax = std::max( bmax, v );
            }

            if( amax <= bmin + slack || bmax <= amin + slack )
                return false;
        }
    }

    return true;
}


bool inRing( const std::vector<P2>& aRing, const P2& p )
{
    bool in = false;

    for( size_t i = 0, j = aRing.size() - 1; i < aRing.size(); j = i++ )
    {
        const P2& a = aRing[i];
        const P2& b = aRing[j];

        if( ( a[1] > p[1] ) != ( b[1] > p[1] ) && p[0] < ( b[0] - a[0] ) * ( p[1] - a[1] ) / ( b[1] - a[1] ) + a[0] )
            in = !in;
    }

    return in;
}


std::vector<PART> readParts( const BOARD* aBoard )
{
    std::vector<PART> parts;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        PART f;
        f.ref = fp->GetReference().ToStdString( wxConvUTF8 );
        f.id = fp->m_Uuid.AsStdString();
        f.pos = { fp->GetPosition().x / 1e6, fp->GetPosition().y / 1e6 };
        f.rotDeg = fp->GetOrientation().AsDegrees();
        f.back = fp->GetLayer() == B_Cu;

        // the part's box in its own frame: its courtyard, else its pads
        double x0 = 1e300, y0 = 1e300, x1 = -1e300, y1 = -1e300;
        auto   grow = [&]( const P2& aBoardPt, double aHalf )
        {
            P2 l = rot( { aBoardPt[0] - f.pos[0], aBoardPt[1] - f.pos[1] }, -f.rotDeg );
            x0 = std::min( x0, l[0] - aHalf );
            y0 = std::min( y0, l[1] - aHalf );
            x1 = std::max( x1, l[0] + aHalf );
            y1 = std::max( y1, l[1] + aHalf );
        };

        for( PCB_LAYER_ID layer : { F_CrtYd, B_CrtYd } )
        {
            for( const auto& loop : CourtyardLoops( fp, layer ) )
                for( const P2& p : loop )
                    grow( p, 0 );
        }

        bool courtyard = x1 > x0;

        for( const PAD* pad : fp->Pads() )
        {
            P2 pp = { pad->GetPosition().x / 1e6, pad->GetPosition().y / 1e6 };

            if( !courtyard )
            {
                VECTOR2I sz = pad->GetBoundingBox().GetSize();
                grow( pp, std::min( sz.x, sz.y ) / 2e6 );
            }

            if( pad->GetNetCode() > 0 )
                f.pads.emplace_back( pad->GetNetCode(), pp );
        }

        if( x1 <= x0 )
        {
            x0 = y0 = -0.5;
            x1 = y1 = 0.5;
        }

        for( const P2& l : std::vector<P2>{ { x0, y0 }, { x1, y0 }, { x1, y1 }, { x0, y1 } } )
        {
            P2 b = rot( l, f.rotDeg );
            f.box.push_back( { f.pos[0] + b[0], f.pos[1] + b[1] } );
        }

        parts.push_back( std::move( f ) );
    }

    std::stable_sort( parts.begin(), parts.end(), []( const PART& a, const PART& b ) { return a.id < b.id; } );
    return parts;
}

} // namespace


double CandidateCost( const CANDIDATE_METRICS& m, const CANDIDATE_WEIGHTS& w )
{
    return r2( w.ratsnest * m.ratsnest + w.crossings * 2 * m.crossings + w.congestion * ( 5 * m.overflow + 10 * std::max( 0.0, m.peak - 1 ) )
               + 50.0 * ( m.clashes + m.outside ) + w.area * 0.02 * m.area );
}


CANDIDATE_METRICS ScorePlacement( const BOARD* aBoard, const std::vector<PLACEMENT>& aPlacements, const BOX4* aOutline, json* aPreview )
{
    CANDIDATE_METRICS m;
    std::vector<PART> parts = readParts( aBoard );

    std::map<std::string, const PLACEMENT*> byId;

    for( const PLACEMENT& p : aPlacements )
        byId[p.id] = &p;

    for( PART& f : parts )
    {
        auto it = byId.find( f.id );

        if( it == byId.end() )
            continue;

        const PLACEMENT& pl = *it->second;
        bool             flip = ( pl.side == "back" ) != f.back;
        P2               to = { pl.x, pl.y };

        for( P2& p : f.box )
            p = moved( p, f, to, pl.rot, flip );

        for( auto& [net, p] : f.pads )
            p = moved( p, f, to, pl.rot, flip );

        f.back = pl.side == "back";
        f.pos = to;
        f.rotDeg = pl.rot;
    }

    // ---- the board's edge: its outline, else the area the placement was given
    std::vector<P2> ring;
    bool            hasRing = EdgeOutlineRing( aBoard, ring ) && ring.size() >= 3;
    double          bx0 = 1e300, by0 = 1e300, bx1 = -1e300, by1 = -1e300;

    if( hasRing )
    {
        for( const P2& p : ring )
        {
            bx0 = std::min( bx0, p[0] );
            by0 = std::min( by0, p[1] );
            bx1 = std::max( bx1, p[0] );
            by1 = std::max( by1, p[1] );
        }
    }
    else if( aOutline && ( *aOutline )[2] > ( *aOutline )[0] )
    {
        bx0 = ( *aOutline )[0];
        by0 = ( *aOutline )[1];
        bx1 = ( *aOutline )[2];
        by1 = ( *aOutline )[3];
    }

    // ---- the parts: their area, clashes, parts off the board
    double px0 = 1e300, py0 = 1e300, px1 = -1e300, py1 = -1e300, boxArea = 0;

    for( const PART& f : parts )
    {
        bool out = false;

        for( const P2& p : f.box )
        {
            px0 = std::min( px0, p[0] );
            py0 = std::min( py0, p[1] );
            px1 = std::max( px1, p[0] );
            py1 = std::max( py1, p[1] );

            if( hasRing ? !inRing( ring, p ) : ( bx1 > bx0 && ( p[0] < bx0 - 1e-6 || p[0] > bx1 + 1e-6 || p[1] < by0 - 1e-6 || p[1] > by1 + 1e-6 ) ) )
                out = true;
        }

        // connectors hang over the edge on purpose: only a part whose middle is off the board is outside
        if( out )
        {
            P2 c = { ( f.box[0][0] + f.box[2][0] ) / 2, ( f.box[0][1] + f.box[2][1] ) / 2 };

            if( hasRing ? !inRing( ring, c ) : ( c[0] < bx0 || c[0] > bx1 || c[1] < by0 || c[1] > by1 ) )
                m.outside++;
        }

        double w = std::hypot( f.box[1][0] - f.box[0][0], f.box[1][1] - f.box[0][1] );
        double h = std::hypot( f.box[2][0] - f.box[1][0], f.box[2][1] - f.box[1][1] );
        boxArea += w * h;
    }

    for( size_t i = 0; i < parts.size(); i++ )
    {
        for( size_t j = i + 1; j < parts.size(); j++ )
        {
            if( parts[i].back == parts[j].back && quadsOverlap( parts[i].box, parts[j].box ) )
                m.clashes++;
        }
    }

    if( px1 > px0 )
        m.area = r2( ( px1 - px0 ) * ( py1 - py0 ) );

    if( bx1 <= bx0 )
    {
        bx0 = px0;
        by0 = py0;
        bx1 = px1;
        by1 = py1;
    }

    double boardArea = ( bx1 - bx0 ) * ( by1 - by0 );
    m.fill = boardArea > 0 ? r2( boxArea / boardArea ) : 0;

    // ---- the connections: a spanning tree per signal net
    std::map<int, std::vector<P2>> netPads;

    for( const PART& f : parts )
        for( const auto& [net, p] : f.pads )
            netPads[net].push_back( p );

    struct EDGE
    {
        P2  a, b;
        int net;
    };

    std::vector<EDGE> edges;

    for( auto& [code, pts] : netPads )
    {
        NETINFO_ITEM* ni = aBoard->FindNet( code );

        if( !ni || pts.size() < 2 || pts.size() > 150 )
            continue;

        const std::string name = ni->GetNetname().ToStdString( wxConvUTF8 );

        if( IsGround( name ) || IsSupply( name ) )
            continue;

        // Prim
        std::vector<bool>   in( pts.size(), false );
        std::vector<double> best( pts.size(), 1e300 );
        std::vector<int>    from( pts.size(), 0 );
        in[0] = true;

        for( size_t k = 1; k < pts.size(); k++ )
            best[k] = std::hypot( pts[k][0] - pts[0][0], pts[k][1] - pts[0][1] );

        for( size_t n = 1; n < pts.size(); n++ )
        {
            int    pick = -1;
            double d = 1e300;

            for( size_t k = 0; k < pts.size(); k++ )
            {
                if( !in[k] && best[k] < d )
                {
                    d = best[k];
                    pick = (int) k;
                }
            }

            if( pick < 0 )
                break;

            in[pick] = true;

            if( d > 1e-6 )
            {
                edges.push_back( { pts[from[pick]], pts[pick], code } );
                m.ratsnest += d;
                m.longest = std::max( m.longest, d );
            }

            for( size_t k = 0; k < pts.size(); k++ )
            {
                double nd = std::hypot( pts[k][0] - pts[pick][0], pts[k][1] - pts[pick][1] );

                if( !in[k] && nd < best[k] )
                {
                    best[k] = nd;
                    from[k] = pick;
                }
            }
        }
    }

    m.ratsnest = r2( m.ratsnest );
    m.longest = r2( m.longest );
    m.connections = (int) edges.size();

    if( edges.size() <= 5000 )
    {
        for( size_t i = 0; i < edges.size(); i++ )
        {
            for( size_t j = i + 1; j < edges.size(); j++ )
            {
                if( edges[i].net != edges[j].net && segmentsCross( edges[i].a, edges[i].b, edges[j].a, edges[j].b ) )
                    m.crossings++;
            }
        }
    }

    // ---- congestion: each connection's wire spread over its box (RUDY), against what the layers carry
    double pitch = 0.4;

    if( std::shared_ptr<NET_SETTINGS> ns = aBoard->GetDesignSettings().m_NetSettings )
    {
        if( NETCLASS* d = ns->GetDefaultNetclass().get() )
        {
            double p = ( d->GetTrackWidth() + d->GetClearance() ) / 1e6;

            if( p > 0.05 )
                pitch = p;
        }
    }

    int    layers = std::max( 1, aBoard->GetCopperLayerCount() );
    double W = bx1 - bx0, H = by1 - by0;
    json   hot = json::array();

    if( W > 0 && H > 0 && !edges.empty() )
    {
        double cell = std::max( 1.0, std::max( W, H ) / 60 );
        int    nx = std::max( 1, (int) std::ceil( W / cell ) ), ny = std::max( 1, (int) std::ceil( H / cell ) );
        std::vector<double> demand( (size_t) nx * ny, 0 );

        for( const EDGE& e : edges )
        {
            double ex0 = std::min( e.a[0], e.b[0] ), ex1 = std::max( e.a[0], e.b[0] );
            double ey0 = std::min( e.a[1], e.b[1] ), ey1 = std::max( e.a[1], e.b[1] );
            double wire = ( ex1 - ex0 ) + ( ey1 - ey0 );

            if( ex1 - ex0 < pitch )
            {
                double c = ( ex0 + ex1 ) / 2;
                ex0 = c - pitch / 2;
                ex1 = c + pitch / 2;
            }

            if( ey1 - ey0 < pitch )
            {
                double c = ( ey0 + ey1 ) / 2;
                ey0 = c - pitch / 2;
                ey1 = c + pitch / 2;
            }

            double area = ( ex1 - ex0 ) * ( ey1 - ey0 );
            int    ix0 = std::max( 0, (int) std::floor( ( ex0 - bx0 ) / cell ) ), ix1 = std::min( nx - 1, (int) std::floor( ( ex1 - bx0 ) / cell ) );
            int    iy0 = std::max( 0, (int) std::floor( ( ey0 - by0 ) / cell ) ), iy1 = std::min( ny - 1, (int) std::floor( ( ey1 - by0 ) / cell ) );

            for( int iy = iy0; iy <= iy1; iy++ )
            {
                for( int ix = ix0; ix <= ix1; ix++ )
                {
                    double cx0 = bx0 + ix * cell, cy0 = by0 + iy * cell;
                    double ox = std::min( ex1, cx0 + cell ) - std::max( ex0, cx0 );
                    double oy = std::min( ey1, cy0 + cell ) - std::max( ey0, cy0 );

                    if( ox > 0 && oy > 0 )
                        demand[(size_t) iy * nx + ix] += wire * ox * oy / area;
                }
            }
        }

        double capacity = layers * cell * cell / pitch;
        int    over = 0;
        std::vector<std::pair<double, int>> ranked;

        for( size_t i = 0; i < demand.size(); i++ )
        {
            double ratio = demand[i] / capacity;
            m.peak = std::max( m.peak, ratio );

            if( ratio > 1 )
                over++;

            if( ratio >= 0.5 )
                ranked.emplace_back( ratio, (int) i );
        }

        m.peak = r2( m.peak );
        m.overflow = r2( 100.0 * over / demand.size() );

        if( aPreview )
        {
            std::stable_sort( ranked.begin(), ranked.end(),
                              []( const std::pair<double, int>& a, const std::pair<double, int>& b )
                              { return a.first != b.first ? a.first > b.first : a.second < b.second; } );

            for( size_t i = 0; i < ranked.size() && i < 80; i++ )
            {
                int ix = ranked[i].second % nx, iy = ranked[i].second / nx;
                hot.push_back( { r2( bx0 + ix * cell ), r2( by0 + iy * cell ), r2( cell ), r2( ranked[i].first ) } );
            }
        }
    }

    if( aPreview )
    {
        json jp = json::array(), lines = json::array();

        for( const PART& f : parts )
        {
            json row = json::array( { f.ref, f.back ? 1 : 0 } );

            for( const P2& p : f.box )
            {
                row.push_back( r2( p[0] ) );
                row.push_back( r2( p[1] ) );
            }

            jp.push_back( row );
        }

        // the longest connections first: they are what the eye judges a placement by
        std::vector<size_t> order( edges.size() );

        for( size_t i = 0; i < order.size(); i++ )
            order[i] = i;

        auto len = [&]( size_t i ) { return std::hypot( edges[i].a[0] - edges[i].b[0], edges[i].a[1] - edges[i].b[1] ); };
        std::stable_sort( order.begin(), order.end(), [&]( size_t a, size_t b ) { return len( a ) > len( b ); } );

        for( size_t k = 0; k < order.size() && k < 800; k++ )
        {
            const EDGE& e = edges[order[k]];
            lines.push_back( { r2( e.a[0] ), r2( e.a[1] ), r2( e.b[0] ), r2( e.b[1] ) } );
        }

        *aPreview = { { "parts", jp }, { "lines", lines }, { "hot", hot }, { "box", { r2( bx0 ), r2( by0 ), r2( bx1 ), r2( by1 ) } } };
    }

    return m;
}


json CandidateMetricsJson( const CANDIDATE_METRICS& m )
{
    return { { "ratsnest", m.ratsnest }, { "connections", m.connections }, { "crossings", m.crossings }, { "peak", m.peak },
             { "overflow", m.overflow }, { "clashes", m.clashes }, { "outside", m.outside }, { "area", m.area }, { "fill", m.fill },
             { "longest", m.longest } };
}


LAYOUT_CANDIDATES LayoutCandidates( const BOARD* aBoard, const LAYOUT_CANDIDATE_OPTIONS& o )
{
    LAYOUT_CANDIDATES out;
    int               count = std::max( 2, std::min( 12, o.count ) );
    double            sp = o.place.spacing;
    JOB_TALK          talk( "layout_candidates" );
    static const double mult[] = { 1, 1, 1.5, 0.7, 1, 1.25 };

    EdgeOutlineRing( aBoard, out.outline );
    out.current = ScorePlacement( aBoard, {}, o.place.outline ? &*o.place.outline : nullptr, o.preview ? &out.currentPreview : nullptr );
    out.currentCost = CandidateCost( out.current, o.weights );

    for( int i = 0; i < count; i++ )
    {
        if( i && talk.Stop( 0 ) )
        {
            talk.Log( "stopped after " + std::to_string( i ) + " of " + std::to_string( count ) + " candidates" );
            break;
        }

        LAYOUT_CANDIDATE c;
        c.name = std::string( 1, (char) ( 'A' + i ) );
        c.seed = i == 0 ? 0 : o.seed + i - 1;
        c.spacing = r2( sp * mult[i % 6] );
        c.choice = i == 0 ? "as Auto Place gives it" : "seed " + std::to_string( c.seed ) + ", spacing " + ToFixed( c.spacing, 2 ) + " mm";
        talk.Progress( { { "stage", "candidate" }, { "done", i }, { "total", count }, { "choice", c.choice }, { "progress", (double) i / count } }, 0 );

        PLACE_OPTIONS po = o.place;
        po.seed = c.seed;
        po.spacing = c.spacing;
        c.result = Autoplace( aBoard, po );
        c.metrics = ScorePlacement( aBoard, c.result.placements, &c.result.outline, o.preview ? &c.preview : nullptr );
        c.cost = CandidateCost( c.metrics, o.weights );
        talk.Log( "candidate " + c.name + " (" + c.choice + "): cost " + ToFixed( c.cost, 1 ) + ", " + ToFixed( c.metrics.ratsnest, 0 ) + " mm to route, "
                  + std::to_string( c.metrics.crossings ) + " crossings, " + std::to_string( c.metrics.clashes ) + " clashes" );
        out.list.push_back( std::move( c ) );
    }

    out.cancelled = talk.control == JOB_CANCEL;

    std::stable_sort( out.list.begin(), out.list.end(), []( const LAYOUT_CANDIDATE& a, const LAYOUT_CANDIDATE& b ) { return a.cost < b.cost; } );

    double best = out.list.empty() ? 0 : out.list[0].cost;

    for( size_t i = 0; i < out.list.size(); i++ )
    {
        out.list[i].rank = (int) i + 1;
        out.list[i].score = out.list[i].cost > 0 ? std::round( 1000.0 * best / out.list[i].cost ) / 10 : 100;
    }

    out.currentScore = out.currentCost > 0 ? std::min( 100.0, std::round( 1000.0 * best / out.currentCost ) / 10 ) : 100;
    return out;
}


json LayoutCandidatesJson( const BOARD* aBoard, const json& a )
{
    LAYOUT_CANDIDATE_OPTIONS o;
    o.place = PlaceOptions( a );

    if( a.contains( "count" ) && a["count"].is_number() )
        o.count = (int) a["count"].get<double>();

    if( a.contains( "seed" ) && a["seed"].is_number() )
        o.seed = std::max( 1, (int) a["seed"].get<double>() );

    o.preview = a.value( "preview", true );

    if( a.contains( "weights" ) && a["weights"].is_object() )
    {
        const json& w = a["weights"];
        auto        take = [&]( const char* k, double& v )
        {
            if( w.contains( k ) && w[k].is_number() )
                v = std::max( 0.0, std::min( 10.0, w[k].get<double>() ) );
        };

        take( "ratsnest", o.weights.ratsnest );
        take( "crossings", o.weights.crossings );
        take( "congestion", o.weights.congestion );
        take( "area", o.weights.area );
    }

    LAYOUT_CANDIDATES r = LayoutCandidates( aBoard, o );

    if( r.cancelled )
        return { { "cancelled", true } };

    json list = json::array();

    for( const LAYOUT_CANDIDATE& c : r.list )
    {
        json row = { { "rank", c.rank }, { "name", c.name }, { "choice", c.choice }, { "seed", c.seed }, { "spacing", c.spacing },
                     { "cost", c.cost }, { "score", c.score }, { "metrics", CandidateMetricsJson( c.metrics ) },
                     { "placements", PlaceResultJson( c.result )["placements"] }, { "groups", (int) c.result.groups.size() } };

        if( o.preview )
            row["preview"] = c.preview;

        list.push_back( row );
    }

    json outline = json::array();

    for( const auto& p : r.outline )
        outline.push_back( { r2( p[0] ), r2( p[1] ) } );

    json cur = { { "cost", r.currentCost }, { "score", r.currentScore }, { "metrics", CandidateMetricsJson( r.current ) } };

    if( o.preview )
        cur["preview"] = r.currentPreview;

    return { { "candidates", list },
             { "current", cur },
             { "outline", outline },
             { "weights",
               { { "ratsnest", o.weights.ratsnest }, { "crossings", o.weights.crossings }, { "congestion", o.weights.congestion }, { "area", o.weights.area } } } };
}

} // namespace ANALYSIS
