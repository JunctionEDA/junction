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

// router/route.ts: where a route starts at a pad, the exact clearance check against the board, the widths impedance
// asks for, and which connections run as differential pairs.

#include <unordered_set>
#include "ar_router.h"

#include "../bga_fanout.h"   // JsNumber
#include "ar_names.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

const int OB = 2;   // the obstacle index's bucket, mm

int64_t bucket( double x, double y )
{
    return ( (int64_t) x << 32 ) ^ ( (int64_t) y & 0xffffffff );
}

std::string key3( const Pt& p )
{
    return jsToFixed( p[0], 3 ) + "," + jsToFixed( p[1], 3 );
}

std::string partOfName( const std::string& r )
{
    const size_t dot = r.rfind( '.' );
    return dot == std::string::npos ? r : r.substr( 0, dot );
}

bool has( const std::vector<int>& v, int x )
{
    return std::find( v.begin(), v.end(), x ) != v.end();
}

Box bbOf( const Shape& s )
{
    if( s.t == Shape::CIRCLE )
        return { s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r };

    return { std::min( s.a[0], s.b[0] ) - s.r, std::min( s.a[1], s.b[1] ) - s.r, std::max( s.a[0], s.b[0] ) + s.r, std::max( s.a[1], s.b[1] ) + s.r };
}

/// impedance.ts widthFor: the track width that gives the target impedance, by bisection.
std::optional<double> widthFor( const TRACE& tr, double target, std::optional<double> gap = std::nullopt )
{
    auto f = [&]( double w ) { return ( !gap ? Z0( tr, w ) : Zdiff( tr, w, *gap ) ) - target; };
    double lo = 0.05, hi = 6;

    if( f( lo ) < 0 || f( hi ) > 0 )
        return std::nullopt;

    for( int i = 0; i < 60; i++ )
    {
        const double mid = ( lo + hi ) / 2;

        if( f( mid ) > 0 )
            lo = mid;
        else
            hi = mid;
    }

    return ( lo + hi ) / 2;
}

double r2( double v )
{
    return jsRound( v * 100 ) / 100;
}

std::string num( double v )
{
    return JsNumber( v );
}

} // namespace

/// The free cell a route starts from at an anchor: its own cell, else the nearest free one still on the pad.
std::optional<Terminal> Router::access( const Anchor& a, const std::vector<U16>& maps, const std::vector<uint8_t>* aRt )
{
    const std::vector<uint8_t>& rt = aRt ? *aRt : G.routable;
    const double                cx = ( a.p[0] - G.ox ) / G.g, cy = ( a.p[1] - G.oy ) / G.g;
    std::vector<int>            layers;

    for( int l : a.layers )
    {
        if( rt[l] )
            layers.push_back( l );
    }

    if( layers.empty() )
        return std::nullopt;

    std::optional<Terminal> best;
    double                  bd = INF;
    const int               R = a.shape ? (int) std::min( 6.0, std::ceil( 1 / G.g ) ) : 0;
    const int               rx = (int) jsRound( cx ), ry = (int) jsRound( cy );

    for( int iy = ry - R; iy <= ry + R; iy++ )
    {
        for( int ix = rx - R; ix <= rx + R; ix++ )
        {
            if( ix < 0 || iy < 0 || ix >= G.W || iy >= G.H )
                continue;

            const double d = jsHypot( ix - cx, iy - cy );

            if( d >= bd )
                continue;

            if( R && d > 0.71 && pointGap( *a.shape, G.ox + ix * G.g, G.oy + iy * G.g ) > 0 )
                continue;

            std::vector<int> free;

            for( int l : layers )
            {
                if( !maps[l][iy * G.W + ix] )
                    free.push_back( l );
            }

            if( free.empty() )
                continue;

            bd = d;
            best = Terminal{ ix, iy, free, std::nullopt };
        }
    }

    return best ? best : escape( a, maps, layers );
}

/// A pad with no legal track centre on the grid (a fine-pitch pad whose row falls between grid rows): leave it
/// straight along its own axis, off the grid, to the first point from which a grid cell is reached, both pieces
/// checked exactly against everything around.
std::optional<Terminal> Router::escape( const Anchor& a, const std::vector<U16>& maps, const std::vector<int>& layers )
{
    if( !a.axis || !cur )
        return std::nullopt;

    const double      w = cur->cls->width, clr = cur->cls->clr;
    const std::string net = cur->net;

    for( double t = G.g; t <= 3; t += G.g / 2 )
    {
        for( int sgn : { 1, -1 } )
        {
            const Pt  q{ r6( a.p[0] + ( *a.axis )[0] * t * sgn ), r6( a.p[1] + ( *a.axis )[1] * t * sgn ) };
            const int ix = (int) jsRound( ( q[0] - G.ox ) / G.g ), iy = (int) jsRound( ( q[1] - G.oy ) / G.g );

            if( ix < 0 || iy < 0 || ix >= G.W || iy >= G.H )
                continue;

            std::vector<int> free;

            for( int l : layers )
            {
                if( !maps[l][iy * G.W + ix] )
                    free.push_back( l );
            }

            if( free.empty() )
                continue;

            const Pt         c{ r6( G.ox + ix * G.g ), r6( G.oy + iy * G.g ) };
            std::vector<int> ok;

            for( int l : free )
            {
                if( clearOf( Shape::Seg( a.p, q, w / 2 ), l, net, clr ) && clearOf( Shape::Seg( q, c, w / 2 ), l, net, clr ) )
                    ok.push_back( l );
            }

            if( !ok.empty() )
                return Terminal{ ix, iy, ok, q };
        }
    }

    return std::nullopt;
}

/// The widest track that can leave a fine-pitch pad along its axis and keep the clearance to what is beside it.
double Router::roomAt( const Anchor& a, const std::string& net )
{
    if( !a.axis || !a.narrow || !*a.narrow || *a.narrow > 0.35 )
        return INF;

    const double clr = std::max( s.netClearance( net ), s.minClearance );
    index();
    double                           half = INF;
    std::unordered_set<const OEntry*> seen;

    for( int sgn : { 1, -1 } )
    {
        double      h = INF;
        const Pt    b{ a.p[0] + ( *a.axis )[0] * 0.45 * sgn, a.p[1] + ( *a.axis )[1] * 0.45 * sgn };
        const Shape sh = Shape::Seg( a.p, b, 0 );
        seen.clear();

        for( double y = std::floor( ( std::min( a.p[1], b[1] ) - 1 ) / OB ); y <= std::floor( ( std::max( a.p[1], b[1] ) + 1 ) / OB ); y++ )
        {
            for( double x = std::floor( ( std::min( a.p[0], b[0] ) - 1 ) / OB ); x <= std::floor( ( std::max( a.p[0], b[0] ) + 1 ) / OB ); x++ )
            {
                auto it = oidx->find( bucket( x, y ) );

                if( it == oidx->end() )
                    continue;

                for( const OEntry* e : it->second )
                {
                    if( !seen.insert( e ).second )
                        continue;

                    if( !e->o->net.empty() && e->o->net == net )
                        continue;

                    bool on = false;

                    for( int l : e->o->layers )
                    {
                        if( has( a.layers, l ) )
                        {
                            on = true;
                            break;
                        }
                    }

                    if( !on )
                        continue;

                    const double v = shapeGap( *e->o->shape, sh ) - ( e->o->edge ? G.edgeClr : std::max( e->o->clr, clr ) );

                    if( v < h )
                        h = v;
                }
            }
        }

        if( sgn == 1 || h > half )
            half = sgn == 1 ? h : std::max( half, h );   // the better of the two ways out
    }

    return half == INF ? INF : std::max( 0.0, 2 * ( half - G.margin - 0.004 ) );
}

const std::vector<const OEntry*>* Router::oidxAt( double x, double y ) const
{
    if( !oidx )
        return nullptr;

    auto it = oidx->find( bucket( x, y ) );
    return it == oidx->end() ? nullptr : &it->second;
}

void Router::index()
{
    if( oidx )
        return;

    oidx.emplace();
    oentries.clear();

    auto full = []( const Shape& sh ) -> Box
    {
        if( sh.t == Shape::CIRCLE )
            return { sh.x - sh.r, sh.y - sh.r, sh.x + sh.r, sh.y + sh.r };

        if( sh.t == Shape::SEG )
            return { std::min( sh.a[0], sh.b[0] ) - sh.r, std::min( sh.a[1], sh.b[1] ) - sh.r, std::max( sh.a[0], sh.b[0] ) + sh.r, std::max( sh.a[1], sh.b[1] ) + sh.r };

        double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

        auto take = [&]( const Pt& p )
        {
            x0 = std::min( x0, p[0] ); y0 = std::min( y0, p[1] ); x1 = std::max( x1, p[0] ); y1 = std::max( y1, p[1] );
        };

        if( sh.t == Shape::PATH || sh.t == Shape::POLY )
        {
            for( const Pt& p : sh.pts )
                take( p );
        }
        else
        {
            const double hh = jsHypot( sh.w, sh.h ) / 2;
            take( { sh.x - hh, sh.y - hh } );
            take( { sh.x + hh, sh.y + hh } );
        }

        const double o = sh.r;
        return { x0 - o, y0 - o, x1 + o, y1 + o };
    };

    auto add = [&]( const ObstacleP& o )
    {
        oentries.push_back( std::make_unique<OEntry>( OEntry{ o, full( *o->shape ) } ) );
        const OEntry* e = oentries.back().get();

        for( double y = std::floor( e->bb[1] / OB ); y <= std::floor( e->bb[3] / OB ); y++ )
        {
            for( double x = std::floor( e->bb[0] / OB ); x <= std::floor( e->bb[2] / OB ); x++ )
                ( *oidx )[bucket( x, y )].push_back( e );
        }
    };

    for( auto& [net, list] : G.obstacles )
    {
        for( const ObstacleP& o : list )
        {
            if( o->shape->t == Shape::PATH && o->shape->pts.size() > 2 )
            {
                for( size_t i = 0; i + 1 < o->shape->pts.size(); i++ )
                {
                    ObstacleP piece = std::make_shared<Obstacle>();
                    piece->net = o->net; piece->layers = o->layers; piece->clr = o->clr; piece->edge = o->edge;
                    piece->shape = mk( Shape::Seg( o->shape->pts[i], o->shape->pts[i + 1], o->shape->r ) );
                    add( piece );
                }
            }
            else
            {
                add( o );
            }
        }
    }
}

/// Whether a round or straight piece of copper of a net keeps its clearance to everything else on a layer.
bool Router::clearOf( const Shape& shape, int layer, const std::string& net, double clr, Why* why )
{
    index();
    const Box    bb = bbOf( shape );
    const double mg = std::max( { clr, s.clearance, G.edgeClr } ) + 0.3;
    std::unordered_set<const OEntry*> seen;

    for( double y = std::floor( ( bb[1] - mg ) / OB ); y <= std::floor( ( bb[3] + mg ) / OB ); y++ )
    {
        for( double x = std::floor( ( bb[0] - mg ) / OB ); x <= std::floor( ( bb[2] + mg ) / OB ); x++ )
        {
            auto it = oidx->find( bucket( x, y ) );

            if( it == oidx->end() )
                continue;

            for( const OEntry* e : it->second )
            {
                if( !seen.insert( e ).second )
                    continue;

                if( !e->o->net.empty() && e->o->net == net )
                    continue;

                if( !has( e->o->layers, layer ) )
                    continue;

                const double need = ( e->o->edge ? G.edgeClr : std::max( e->o->clr, clr ) ) - 5e-5;

                if( e->bb[0] > bb[2] + need || e->bb[2] < bb[0] - need || e->bb[1] > bb[3] + need || e->bb[3] < bb[1] - need )
                    continue;

                const double gap = shapeGap( *e->o->shape, shape );

                if( gap < need )
                {
                    if( why )
                    {
                        why->net = e->o->net;
                        why->gap = gap;
                        why->need = need + 5e-5;
                    }

                    return false;
                }
            }
        }
    }

    if( !curSoft )
    {
        for( const ConnP& c : conns )
        {
            if( !c->nodes || c->net == net )
                continue;

            const double need = std::max( c->cls->clr, clr ) - 5e-5;

            for( const ObstacleP& o : c->shapes )
            {
                if( !has( o->layers, layer ) )
                    continue;

                const Box ob = bbOf( *o->shape );

                if( ob[0] > bb[2] + need || ob[2] < bb[0] - need || ob[1] > bb[3] + need || ob[3] < bb[1] - need )
                    continue;

                if( shapeGap( *o->shape, shape ) < need )
                    return false;
            }
        }
    }

    return true;
}

/// Islands of a net joined by the routes laid so far.
std::vector<int> Router::components( const NetInfo& net )
{
    std::vector<int> parent( net.clusters );

    for( int i = 0; i < net.clusters; i++ )
        parent[i] = i;

    auto find = [&]( int i )
    {
        while( parent[i] != i )
        {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }

        return i;
    };

    for( const ConnP& c : net.conns )
    {
        if( c->nodes )
        {
            const int rb = find( c->b->cluster );   // JS evaluates the target first; both orders give the same result
            parent[find( c->a->cluster )] = rb;
        }
    }

    std::vector<int> out( net.clusters );

    for( int i = 0; i < net.clusters; i++ )
        out[i] = find( i );

    return out;
}

void Router::cellsOf( const Conn& conn, std::vector<Node>& out, JsMap<int, int>& owner )
{
    if( conn.pair )
        return;   // a pair's tracks run beside these cells, and nothing tees into a pair

    const std::vector<Node>& nodes = *conn.nodes;

    for( size_t i = 0; i + 1 < nodes.size(); i++ )
    {
        const Node& a = nodes[i];
        const Node& b = nodes[i + 1];

        if( a.l != b.l )
            continue;

        const int n = std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ), sx = ( b.ix > a.ix ) - ( b.ix < a.ix ),
                  sy = ( b.iy > a.iy ) - ( b.iy < a.iy );

        for( int k = 0; k <= n; k++ )
        {
            const int ix = a.ix + sx * k, iy = a.iy + sy * k;
            out.push_back( { ix, iy, a.l } );
            owner.set( a.l * G.W * G.H + iy * G.W + ix, conn.id );
        }
    }
}

/// The way out of the part at a pad: along its axis, away from the middle of the part's pads.
std::optional<Pt> Router::outward( const Anchor& a )
{
    if( !a.axis )
        return std::nullopt;

    if( !refPads )
    {
        JsMap<std::string, std::array<double, 3>> sum;

        for( auto& [k, v] : padNames )
        {
            const std::string r = partOfName( v );
            const size_t      comma = k.find( ',' );
            const double      x = std::stod( k.substr( 0, comma ) ), y = std::stod( k.substr( comma + 1 ) );
            std::array<double, 3>& t = sum.at( r );
            t[0] += x;
            t[1] += y;
            t[2]++;
        }

        refPads.emplace();

        for( auto& [r, t] : sum )
            refPads->set( r, Pt{ t[0] / t[2], t[1] / t[2] } );
    }

    const std::string ref = partOfName( padNames.value( key3( a.p ) ) );
    const Pt*         c = refPads->get( ref );

    if( !c )
        return std::nullopt;

    const double sd = ( a.p[0] - ( *c )[0] ) * ( *a.axis )[0] + ( a.p[1] - ( *c )[1] ) * ( *a.axis )[1];

    if( std::fabs( sd ) < 0.05 )
        return std::nullopt;

    return sd > 0 ? *a.axis : Pt{ -( *a.axis )[0], -( *a.axis )[1] };
}

std::string Router::padName( const Pt& p )
{
    const std::string* n = padNames.get( key3( p ) );
    return n && !n->empty() ? *n : "(" + num( r6( p[0] ) ) + ", " + num( r6( p[1] ) ) + ")";
}

/// Work out, before anything is laid, the width (and for pairs the gap) each impedance-controlled net needs on this
/// stackup.  A geometry the board cannot reasonably carry is reported and left at the class width.
void Router::sizeForImpedance( const std::vector<std::string>& keys )
{
    if( !opts.impedance )
        return;

    const STACKUP& stack = m.stackup;
    std::string    outer = G.layers[0];

    for( size_t l = 0; l < G.layers.size(); l++ )
    {
        if( G.routable[l] )
        {
            outer = G.layers[l];
            break;
        }
    }

    const std::optional<TRACE> trO = TraceOn( stack, outer );

    if( !trO )
        return;

    const TRACE& tr = *trO;
    std::string  refs;

    for( size_t i = 0; i < tr.reference.size(); i++ )
        refs += ( i ? " and " : "" ) + tr.reference[i];

    const std::string model = std::string( tr.stripline ? "stripline" : "microstrip" ) + " on " + tr.layer + " over " + refs + ", "
                              + num( jsFixed( tr.h, 3 ) ) + " mm of εr " + num( jsFixed( tr.er, 2 ) )
                              + ( stack.assumed ? " (stackup assumed: the board carries none)" : "" );

    auto planned = [&]( const std::string& k )
    {
        const NetPlan* p = opts.planOf( k );
        return p ? p->impedance : 0.0;
    };

    JsMap<std::string, std::vector<std::string>> by;
    std::vector<std::string>                     single;

    for( const std::string& key : keys )
    {
        if( const std::optional<PAIR_NAME> k = pairName( key ) )
            by.at( k->base ).push_back( key );
        else
            single.push_back( key );
    }

    const double minW = std::max( s.minTrackWidth, 0.09 );

    for( auto& [base, e] : by )
    {
        if( e.size() != 2 )
        {
            single.insert( single.end(), e.begin(), e.end() );
            continue;
        }

        double target = planned( e[0] );

        if( !target )
            target = planned( e[1] );

        if( !target )
            target = usualImpedance( e[0], true );

        if( !target )
            continue;

        const double clr = std::max( { s.netClearance( e[0] ), s.netClearance( e[1] ), s.minClearance } );
        const double cw = classFor( e[0] )->width;
        // the tightest gap first (the strongest coupling), then wider ones, until the width is one the board can carry
        std::optional<std::pair<double, double>> pick;
        std::optional<double>                    first;

        for( double g : { std::max( clr, opts.pairGap ? *opts.pairGap : 0.0 ), clr * 1.5, clr * 2, clr * 3 } )
        {
            const std::optional<double> w = widthFor( tr, target, g );

            if( w && !first )
                first = w;

            if( w && *w >= minW && *w <= std::max( 0.6, cw * 3 ) )
            {
                pick = std::make_pair( r2( *w ), r2( g ) );
                break;
            }
        }

        ImpedanceReport rep;
        rep.nets = e; rep.target = target; rep.differential = true; rep.layer = tr.layer; rep.model = model;

        if( pick )
            rep.width = pick->first;
        else if( first )
            rep.width = r2( *first );

        rep.gap = pick ? pick->second : r2( clr );
        rep.applied = !!pick;

        if( pick )
        {
            for( const std::string& n : e )
            {
                zWidth.set( n, pick->first );
                zGap.set( n, pick->second );
            }

            rep.achieved = jsRound( Zdiff( tr, pick->first, pick->second ) );
        }
        else
        {
            rep.note = first ? num( target ) + " Ω needs " + num( r2( *first ) )
                                       + " mm tracks on this stackup, more than the board can carry: routed at the class width ("
                                       + num( jsRound( Zdiff( tr, cw, clr ) ) )
                                       + " Ω). A thinner dielectric under the layer (a 4-layer build) brings the width down."
                             : "no track width gives " + num( target ) + " Ω on this stackup";
        }

        zReports.push_back( rep );
    }

    for( const std::string& key : single )
    {
        double target = planned( key );

        if( !target )
            target = usualImpedance( key, false );

        if( !target )
            continue;

        const double                cw = classFor( key )->width;
        const std::optional<double> w = widthFor( tr, target );
        const bool                  ok = w && *w >= minW && *w <= std::max( 1.2, cw * 5 );
        ImpedanceReport             rep;
        rep.nets = { key }; rep.target = target; rep.differential = false; rep.layer = tr.layer; rep.model = model;

        if( w )
            rep.width = r2( *w );

        rep.applied = ok;

        if( ok )
        {
            zWidth.set( key, r2( *w ) );
            rep.achieved = jsRound( Z0( tr, r2( *w ) ) );
        }
        else if( w && *w < minW )
        {
            rep.note = num( target ) + " Ω needs a " + num( r2( *w ) ) + " mm track on this stackup, under the board's minimum track width ("
                       + num( r2( minW ) ) + " mm): routed at the class width (" + num( jsRound( Z0( tr, cw ) ) ) + " Ω).";
        }
        else if( w )
        {
            rep.note = num( target ) + " Ω needs a " + num( r2( *w ) )
                       + " mm track on this stackup, more than the board can carry: routed at the class width (" + num( jsRound( Z0( tr, cw ) ) )
                       + " Ω). A thinner dielectric under the layer (a 4-layer build), or a coplanar feed with ground beside it, brings the width down.";
        }
        else
        {
            rep.note = "no track width gives " + num( target ) + " Ω on this stackup";
        }

        zReports.push_back( rep );
    }
}

/// The connections of paired nets that start side by side and end side by side: those run as a pair.
std::vector<PairP> Router::findPairs()
{
    struct PN
    {
        NetInfoP p, n;
    };

    JsMap<std::string, PN> by;
    std::vector<PairP>     out;

    for( const NetInfoP& net : nets )
    {
        const std::optional<PAIR_NAME> k = pairName( net->key );

        if( !k )
            continue;

        PN& e = by.at( k->base );
        ( k->pol > 0 ? e.p : e.n ) = net;
    }

    auto d = []( const Anchor& a, const Anchor& b ) { return jsHypot( a.p[0] - b.p[0], a.p[1] - b.p[1] ); };
    const double NEAR_MM = 3;

    for( auto& [base, e] : by )
    {
        if( !e.p || !e.n )
            continue;

        std::set<Conn*> used;

        for( const ConnP& cp : e.p->conns )
        {
            if( cp->len < 2 )
                continue;

            bool   found = false, bestSwap = false;
            double bestD = 0;
            ConnP  bestC;

            for( const ConnP& cn : e.n->conns )
            {
                if( used.count( cn.get() ) )
                    continue;

                const double st = d( *cp->a, *cn->a ) + d( *cp->b, *cn->b ), sw = d( *cp->a, *cn->b ) + d( *cp->b, *cn->a );
                const bool   swap = sw < st;
                const double x = swap ? d( *cp->a, *cn->b ) : d( *cp->a, *cn->a ), y = swap ? d( *cp->b, *cn->a ) : d( *cp->b, *cn->b );

                if( x > NEAR_MM || y > NEAR_MM || x < 1e-3 || y < 1e-3 )
                    continue;

                if( !found || x + y < bestD )
                {
                    found = true;
                    bestD = x + y;
                    bestC = cn;
                    bestSwap = swap;
                }
            }

            if( !found )
                continue;

            used.insert( bestC.get() );
            PairP pr = std::make_shared<Pair>();
            pr->p = e.p; pr->n = e.n; pr->cp = cp; pr->cn = bestC; pr->swap = bestSwap;
            out.push_back( pr );

            // Each net's tree could as well reach another of its pads on the same side (a USB-C socket has two D+ and
            // two D- pads, interleaved): take the two that sit closest together and the same way round as the far end.
            for( int endA = 1; endA >= 0; endA-- )
            {
                const bool end = endA == 1;   // true = "a"
                const bool other = !end;
                const ConnP& cn = pr->cn;
                const bool nEnd = pr->swap ? other : end, nOther = pr->swap ? end : other;

                auto at = []( const ConnP& c, bool isA ) -> AnchorP& { return isA ? c->a : c->b; };

                // the pads this end may move to and the net's tree stays a tree
                auto side = [&]( const NetInfoP& net, const ConnP& c, bool isA )
                {
                    std::set<int> seen{ at( c, isA )->cluster };
                    bool          grew = true;

                    while( grew )
                    {
                        grew = false;

                        for( const ConnP& o : net->conns )
                        {
                            if( o != c )
                            {
                                const int x = o->a->cluster, y = o->b->cluster;

                                if( ( seen.count( x ) != 0 ) != ( seen.count( y ) != 0 ) )
                                {
                                    seen.insert( x );
                                    seen.insert( y );
                                    grew = true;
                                }
                            }
                        }
                    }

                    std::vector<AnchorP> res;

                    for( const AnchorP& a : net->anchors )
                    {
                        if( seen.count( a->cluster ) && a->axis )
                            res.push_back( a );
                    }

                    return res;
                };

                const std::vector<AnchorP> cps = side( e.p, cp, end ), cns = side( e.n, cn, nEnd );

                // the same way round means P on the same side of the run at both ends.  The run leaves each end the way
                // its pads face (out of the part), so a pair that has to come back on itself (a chip whose pins face away
                // from the connector) still compares right; ends turned at odd angles (a QFN at 45 degrees) too.
                auto hand = [&]( const Anchor& a, const Anchor& b ) -> double
                {
                    std::optional<Pt> ex = outward( a );

                    if( !ex )
                        ex = outward( b );

                    const Pt v{ a.p[0] - b.p[0], a.p[1] - b.p[1] };
                    return ex ? jsSign( ( *ex )[0] * v[1] - ( *ex )[1] * v[0] ) : 0;
                };

                const double farHand = hand( *at( cp, other ), *at( cn, nOther ) );

                auto side2 = [&]( const Anchor& a, const Anchor& b )
                {
                    const double h = hand( a, b );
                    return h != 0 && farHand != 0 && h * farHand > 0;
                };

                bool    picked = false;
                double  pickSc = 0;
                AnchorP pa, pb;

                for( const AnchorP& a : cps )
                {
                    for( const AnchorP& b : cns )
                    {
                        const double dd = d( *a, *b );

                        if( dd < 1e-3 || dd > NEAR_MM )
                            continue;

                        const double sc = dd + ( side2( *a, *b ) ? 5 : 0 ) + 0.05 * ( d( *a, *at( cp, other ) ) + d( *b, *at( cn, nOther ) ) );

                        if( !picked || sc < pickSc - 1e-9 )
                        {
                            picked = true;
                            pickSc = sc;
                            pa = a;
                            pb = b;
                        }
                    }
                }

                if( picked && ( pa != at( cp, end ) || pb != at( cn, nEnd ) ) )
                {
                    at( cp, end ) = pa;
                    at( cn, nEnd ) = pb;
                    cp->len = d( *cp->a, *cp->b );
                    cn->len = d( *cn->a, *cn->b );
                    cp->cls = classFor( cp->net, std::min( roomAt( *cp->a, cp->net ), roomAt( *cp->b, cp->net ) ) );
                    cn->cls = classFor( cn->net, std::min( roomAt( *cn->a, cn->net ), roomAt( *cn->b, cn->net ) ) );
                }
            }
        }
    }

    return out;
}

} // namespace AR
} // namespace ANALYSIS
