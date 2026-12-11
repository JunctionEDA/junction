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

// router/route.ts viewReport (lines 1622-1700): what a part's sides look like to the router (free channels at each
// depth, via sites, open connections with their coarse plan, overflowing tile borders).  Nothing is routed.

#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

nlohmann::json Router::viewReport()
{
    const ViewOptions& v = opts.view;
    planGlobal();
    const std::optional<PlanResult>& pl = gplan;

    RuleClassP ref = planRef;

    if( !ref && !G.classes.empty() )
        ref = G.classes.begin()->second;

    if( !ref )
        ref = classFor( !nets.empty() ? nets[0]->key : std::string() );

    auto key = []( const Pt& p ) { return key3( p ); };
    auto r2 = []( double x ) { return jsRound( x * 100 ) / 100; };

    std::vector<const FanRow*> rowsOf;

    if( !v.ref.empty() )
    {
        for( const auto& [k, r] : rows )
        {
            if( !r.pads.empty() && r.pads[0]->name.rfind( v.ref + ".", 0 ) == 0 )
                rowsOf.push_back( &r );
        }
    }

    Box box;

    if( v.box )
    {
        box = *v.box;
    }
    else if( !rowsOf.empty() )
    {
        const double m = v.margin ? *v.margin : 4;
        box = { INF, INF, -INF, -INF };

        for( const FanRow* r : rowsOf )
        {
            for( const FanPadP& q : r->pads )
                box = { std::min( box[0], q->p[0] - m ), std::min( box[1], q->p[1] - m ), std::max( box[2], q->p[0] + m ),
                        std::max( box[3], q->p[1] + m ) };
        }
    }
    else
    {
        box = { G.ox, G.oy, G.ox + G.W * G.g, G.oy + G.H * G.g };
    }

    auto inBox = [&]( const Pt& p ) { return p[0] >= box[0] && p[0] <= box[2] && p[1] >= box[1] && p[1] <= box[3]; };
    auto nameOf = [&]( const Pt& p )
    {
        const std::string* nm = padNames.get( key( p ) );
        return nm && !nm->empty() ? *nm : "(" + num( r2( p[0] ) ) + ", " + num( r2( p[1] ) ) + ")";
    };
    auto bare = []( const std::string& n ) { return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n; };

    JsSet<std::string> openAt;

    for( const ConnP& c : conns )
    {
        if( c->nodes || c->moot )
            continue;

        for( const AnchorP& a : { c->a, c->b } )
        {
            const std::string* nm = padNames.get( key( a->p ) );

            if( nm && !nm->empty() )
                openAt.add( *nm );
        }
    }

    JsMap<std::string, std::string> netAt;

    for( const auto& [net, l] : G.obstacles )
    {
        for( const ObstacleP& o : l )
        {
            if( o->pad && !net.empty() )
            {
                const Box b = bboxOf( *o->shape );
                netAt.set( key( { ( b[0] + b[2] ) / 2, ( b[1] + b[3] ) / 2 } ), net );
            }
        }
    }

    std::vector<double> depths = !v.depths.empty() ? v.depths : std::vector<double>{ 0.3, 1, 2, 3 };

    if( depths.size() > 6 )
        depths.resize( 6 );

    auto compass = []( const Pt& n )
    {
        static const char* names[] = { "E", "SE", "S", "SW", "W", "NW", "N", "NE" };
        const long         i = (long) jsRound( jsAtan2( n[1], n[0] ) / ( M_PI / 4 ) );
        return std::string( names[( ( i % 8 ) + 8 ) % 8] );
    };

    std::vector<int> rt;

    for( int l = 0; l < (int) G.routable.size(); l++ )
    {
        if( G.routable[l] )
            rt.push_back( l );
    }

    const double g = G.g;
    auto cellAt = [&]( double x, double y )
    {
        const double ix = jsRound( ( x - G.ox ) / g ), iy = jsRound( ( y - G.oy ) / g );
        return ix < 0 || iy < 0 || ix >= G.W || iy >= G.H ? -1 : (int) iy * G.W + (int) ix;
    };

    std::vector<const Obstacle*> obs;

    for( const auto& [net, l] : G.obstacles )
    {
        for( const ObstacleP& o : l )
            obs.push_back( o.get() );
    }

    auto padOf = [&]( const Obstacle& o )
    {
        const Box          b = bboxOf( *o.shape );
        const std::string* nm = padNames.get( key( { ( b[0] + b[2] ) / 2, ( b[1] + b[3] ) / 2 } ) );
        return nm && !nm->empty() ? partOfName( *nm ) + " pads" : std::string( "pads" );
    };
    auto outsideAt = [&]( int c ) { return !G.outside.empty() && G.outside[c]; };
    auto keepAt = [&]( int l, int c ) { return l < (int) G.keep.size() && !G.keep[l].empty() && G.keep[l][c]; };

    nlohmann::json sides = nlohmann::json::array();

    for( const FanRow* r : rowsOf )
    {
        auto   dot = []( const Pt& p, const Pt& d ) { return p[0] * d[0] + p[1] * d[1]; };
        double edge = -INF;
        std::vector<double> ss;

        for( const FanPadP& q : r->pads )
        {
            edge = std::max( edge, dot( q->p, r->n ) + q->len / 2 );
            ss.push_back( dot( q->p, r->t ) );
        }

        const double s0 = *std::min_element( ss.begin(), ss.end() ), s1 = *std::max_element( ss.begin(), ss.end() );
        double       pitch = INF;

        for( size_t i = 1; i < ss.size(); i++ )
            pitch = std::min( pitch, std::abs( ss[i] - ss[i - 1] ) );

        nlohmann::json pins = nlohmann::json::array();

        for( const FanPadP& q : r->pads )
        {
            const size_t dotAt = q->name.find( '.' );
            const std::string* na = netAt.get( key( q->p ) );
            pins.push_back( { dotAt == std::string::npos ? q->name : q->name.substr( dotAt + 1 ), bare( na ? *na : "" ),
                              openAt.has( q->name ) ? "open" : "" } );
        }

        nlohmann::json channels = nlohmann::json::object();

        for( int l : rt )
        {
            nlohmann::json out = nlohmann::json::array();

            for( double d : depths )
            {
                const double dd = edge + d, a = s0 - d - 0.5, b = s1 + d + 0.5;
                const int    n = std::max( 2, (int) std::ceil( ( b - a ) / g ) );
                const double step = ( b - a ) / n;
                auto         pt = [&]( int i ) -> Pt
                {
                    const double s = a + step * i;
                    return { r->n[0] * dd + r->t[0] * s, r->n[1] * dd + r->t[1] * s };
                };
                int            free = 0, run = 0, tracks = 0;
                JsMap<std::string, int> nts;
                std::string    last;
                const Pt       lo = pt( 0 ), hi = pt( n );
                const Box      bx{ std::min( lo[0], hi[0] ) - 1, std::min( lo[1], hi[1] ) - 1, std::max( lo[0], hi[0] ) + 1,
                                   std::max( lo[1], hi[1] ) + 1 };
                std::vector<const Obstacle*> near_;

                for( const Obstacle* o : obs )
                {
                    if( !has( o->layers, l ) )
                        continue;

                    const Box q = bboxOf( *o->shape );

                    if( q[2] >= bx[0] && q[0] <= bx[2] && q[3] >= bx[1] && q[1] <= bx[3] )
                        near_.push_back( o );
                }

                auto tr = [&]( int cells )
                {
                    return cells > 0 ? (int) std::floor( ( ( cells - 1 ) * step ) / ( ref->width + ref->clr ) + 1e-9 ) + 1 : 0;
                };

                for( int i = 0; i <= n; i++ )
                {
                    const Pt   p = pt( i );
                    const int  c = cellAt( p[0], p[1] );
                    const bool blocked = c < 0 || ref->fixed[l][c] || keepAt( l, c ) || outsideAt( c );

                    if( !blocked )
                    {
                        run++;
                        free++;
                        last.clear();
                        continue;
                    }

                    if( run )
                    {
                        tracks += tr( run );
                        run = 0;
                    }

                    std::string who = c < 0 || outsideAt( c ) ? "edge" : keepAt( l, c ) ? "keep-out" : "";

                    if( who.empty() )
                    {
                        for( const Obstacle* o : near_ )
                        {
                            if( pointGap( *o->shape, p[0], p[1] ) < std::max( o->clr, ref->clr ) + ref->width / 2 + g )
                            {
                                who = o->edge ? "edge" : o->pad ? padOf( *o ) : bare( !o->net.empty() ? o->net : "hole" );
                                break;
                            }
                        }
                    }

                    if( !who.empty() && who != last )
                        nts.set( who, nts.value( who, 0 ) + 1 );

                    last = who;
                }

                if( run )
                    tracks += tr( run );

                nlohmann::json nj = nlohmann::json::object();

                for( const auto& [w, cnt] : nts )
                    nj[w] = cnt;

                out.push_back( { d, tracks, r2( free * step ), nj } );
            }

            channels[G.layers[l]] = out;
        }

        int          vc = 0;
        const double vp = ref->viaD + ref->clr, dmax = depths.back();

        for( double d = 0.2; d <= dmax + 1e-9; d += vp )
        {
            for( double s = s0 - d; s <= s1 + d + 1e-9; s += vp )
            {
                const int c = cellAt( r->n[0] * ( edge + d ) + r->t[0] * s, r->n[1] * ( edge + d ) + r->t[1] * s );

                if( c >= 0 && !outsideAt( c ) && viaFits( G, ref->vfixed, c ) )
                    vc++;
            }
        }

        sides.push_back( { { "side", compass( r->n ) }, { "layer", G.layers[r->pads[0]->layer] }, { "pitch", r2( pitch ) },
                           { "pins", pins }, { "channels", channels }, { "viaSites", vc } } );
    }

    nlohmann::json open = nlohmann::json::array();

    for( const ConnP& c : conns )
    {
        if( c->nodes || c->moot || !( inBox( c->a->p ) || inBox( c->b->p ) ) )
            continue;

        const Corridor* cor = pl ? pl->corridors.get( c->id ) : nullptr;
        nlohmann::json  pts = nlohmann::json::array();

        if( cor && pl )
        {
            const int               GT = pl->nx * pl->ny;
            const std::vector<int>& q = cor->path;
            auto at = [&]( int n ) -> nlohmann::json
            {
                const int rr = n % GT;
                return { r2( G.ox + ( ( rr % pl->nx ) + 0.5 ) * pl->T ), r2( G.oy + ( ( rr / pl->nx ) + 0.5 ) * pl->T ),
                         G.layers[n / GT] };
            };

            for( size_t i = 0; i < q.size(); i++ )
            {
                const bool via = i + 1 < q.size() && std::abs( q[i + 1] - q[i] ) >= GT;
                const bool wasVia = i > 0 && std::abs( q[i] - q[i - 1] ) >= GT;
                const bool turn = i > 0 && i + 1 < q.size() && !via && !wasVia && q[i + 1] - q[i] != q[i] - q[i - 1];

                if( i == 0 || i == q.size() - 1 || via || turn )
                    pts.push_back( at( q[i] ) );
            }
        }

        if( pts.size() > 16 )
        {
            nlohmann::json cut = nlohmann::json::array();

            for( size_t i = 0; i < 8; i++ )
                cut.push_back( pts[i] );

            for( size_t i = pts.size() - 8; i < pts.size(); i++ )
                cut.push_back( pts[i] );

            pts = cut;
        }

        open.push_back( { { "net", bare( c->net ) }, { "from", nameOf( c->a->p ) }, { "to", nameOf( c->b->p ) },
                          { "mm", r2( c->len ) }, { "plan", pts }, { "over", cor ? r2( cor->overflow ) : 0.0 } } );
    }

    nlohmann::json hot = nlohmann::json::array();

    if( pl )
    {
        for( const Hot& h : pl->hot )
        {
            const double x = G.ox + ( h.tx + ( h.side == 0 ? 1 : 0.5 ) ) * pl->T;
            const double y = G.oy + ( h.ty + ( h.side == 1 ? 1 : 0.5 ) ) * pl->T;

            if( !inBox( { x, y } ) )
                continue;

            nlohmann::json nts = nlohmann::json::array();

            for( const std::string& n : h.nets )
                nts.push_back( bare( n ) );

            hot.push_back( { { "at", { r2( x ), r2( y ) } }, { "layer", h.l >= 0 ? G.layers[h.l] : std::string( "via" ) },
                             { "over", r2( h.over ) }, { "nets", nts } } );

            if( hot.size() >= 20 )
                break;
        }
    }

    int given = 0;

    if( pl )
    {
        for( const auto& [id, c] : pl->corridors )
        {
            if( c.given )
                given++;
        }
    }

    nlohmann::json layers = nlohmann::json::array();

    for( int l : rt )
        layers.push_back( G.layers[l] );

    nlohmann::json out = { { "box", { r2( box[0] ), r2( box[1] ), r2( box[2] ), r2( box[3] ) } },
                           { "tile", pl ? pl->T : 0.0 },
                           { "layers", layers },
                           { "sides", sides },
                           { "open", open },
                           { "hot", hot },
                           { "overflow", pl ? r2( pl->overflow ) : 0.0 },
                           { "given", given } };

    if( !v.ref.empty() )
        out["ref"] = v.ref;

    return out;
}

} // namespace AR
} // namespace ANALYSIS
