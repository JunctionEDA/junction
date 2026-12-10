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

// router/route.ts, lines 2520 to 2700: the exact check of everything laid, cutting a route back to where it first
// meets its own net, ground via fences, and why what is still open failed.

#include <unordered_set>
#include "ar_router.h"
#include "ar_router_util.h"

#include <map>
#include <set>

namespace ANALYSIS
{
namespace AR
{

namespace
{

const double GROUP_REACH = 5;

struct VEntry
{
    ObstacleP o;
    Box       bb;
    int       conn;
};

int64_t bucket( double x, double y )
{
    return ( (int64_t) x << 32 ) ^ ( (int64_t) y & 0xffffffff );
}

Box fullBox( const Shape& sh )
{
    if( sh.t == Shape::CIRCLE )
        return { sh.x - sh.r, sh.y - sh.r, sh.x + sh.r, sh.y + sh.r };

    if( sh.t == Shape::SEG )
        return { std::min( sh.a[0], sh.b[0] ) - sh.r, std::min( sh.a[1], sh.b[1] ) - sh.r, std::max( sh.a[0], sh.b[0] ) + sh.r, std::max( sh.a[1], sh.b[1] ) + sh.r };

    double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

    auto take = [&]( double x, double y )
    {
        x0 = std::min( x0, x ); y0 = std::min( y0, y ); x1 = std::max( x1, x ); y1 = std::max( y1, y );
    };

    if( sh.t == Shape::PATH || sh.t == Shape::POLY )
    {
        for( const Pt& p : sh.pts )
            take( p[0], p[1] );
    }
    else
    {
        const double hh = jsHypot( sh.w, sh.h ) / 2;
        take( sh.x - hh, sh.y - hh );
        take( sh.x + hh, sh.y + hh );
    }

    return { x0 - sh.r, y0 - sh.r, x1 + sh.r, y1 + sh.r };
}

std::string key4( const Pt& p )
{
    return jsToFixed( p[0], 4 ) + "," + jsToFixed( p[1], 4 );
}

bool same( const Pt& p, const Pt& q )
{
    return jsHypot( p[0] - q[0], p[1] - q[1] ) < 1e-3;
}

double orient( const Pt& a, const Pt& b, const Pt& c )
{
    return ( b[0] - a[0] ) * ( c[1] - a[1] ) - ( b[1] - a[1] ) * ( c[0] - a[0] );
}

} // namespace

/// The exact check: every new track and via against the real shapes, at the real clearances.  Offenders are dropped.
void Router::validate()
{
    std::vector<std::unique_ptr<VEntry>>                   store;
    std::unordered_map<int64_t, std::vector<const VEntry*>> idx;

    auto add = [&]( const ObstacleP& o, int conn )
    {
        store.push_back( std::make_unique<VEntry>( VEntry{ o, fullBox( *o->shape ), conn } ) );
        const VEntry* e = store.back().get();

        for( double y = std::floor( e->bb[1] / 2 ); y <= std::floor( e->bb[3] / 2 ); y++ )
        {
            for( double x = std::floor( e->bb[0] / 2 ); x <= std::floor( e->bb[2] / 2 ); x++ )
                idx[bucket( x, y )].push_back( e );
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
                    add( piece, -1 );
                }
            }
            else
            {
                add( o, -1 );
            }
        }
    }

    JsSet<int> bad;
    double     maxClr = std::max( G.edgeClr, s.clearance );

    for( auto& [key, c] : G.classes )
        maxClr = std::max( maxClr, c->clr );

    for( const ConnP& c : conns )
    {
        if( !c->nodes )
            continue;

        for( const ObstacleP& o : c->shapes )
        {
            const Box                         bb = fullBox( *o->shape );
            std::unordered_set<const VEntry*> seen;

            for( double y = std::floor( ( bb[1] - maxClr ) / 2 ); y <= std::floor( ( bb[3] + maxClr ) / 2 ) && !bad.has( c->id ); y++ )
            {
                for( double x = std::floor( ( bb[0] - maxClr ) / 2 ); x <= std::floor( ( bb[2] + maxClr ) / 2 ) && !bad.has( c->id ); x++ )
                {
                    auto it = idx.find( bucket( x, y ) );

                    if( it == idx.end() )
                        continue;

                    for( const VEntry* e : it->second )
                    {
                        if( seen.count( e ) || e->conn == c->id )
                            continue;

                        seen.insert( e );

                        if( !e->o->net.empty() && e->o->net == o->net )
                            continue;

                        if( std::none_of( e->o->layers.begin(), e->o->layers.end(), [&]( int l ) { return has( o->layers, l ); } ) )
                            continue;

                        const double need = ( e->o->edge ? G.edgeClr : std::max( e->o->clr, o->clr ) ) - 1e-4;

                        if( e->bb[0] > bb[2] + need || e->bb[2] < bb[0] - need || e->bb[1] > bb[3] + need || e->bb[3] < bb[1] - need )
                            continue;

                        const double gap = shapeGap( *e->o->shape, *o->shape );

                        if( gap < need )
                        {
                            bad.add( c->id );
                            c->why = "rule";
                            ruleHit.set( c->id, e->o->net );
                            dropped.push_back( { c->net, e->o->net, gap, need, *o->shape, *e->o->shape, o->stub } );
                            break;
                        }
                    }
                }
            }

            if( bad.has( c->id ) )
                break;
        }

        if( !bad.has( c->id ) )
        {
            for( const ObstacleP& o : c->shapes )
                add( o, c->id );
        }
    }

    std::function<void( int )> kill = [&]( int id )
    {
        const ConnP c = conns[id];

        if( !c->nodes )
            return;

        place( *c, -1 );
        c->nodes.reset();
        c->shapes.clear();
        c->viaCells.clear();
        c->stubs.clear();

        if( !c->why || c->why->empty() )
            c->why = "rule";

        for( size_t i = 0; i < conns.size(); i++ )
        {
            const ConnP d = conns[i];

            if( d->nodes && d->landed == id )
                kill( d->id );
        }
    };

    selfChecked = 0;

    for( const ConnP& c : conns )
    {
        if( c->nodes )
            selfChecked++;
    }

    for( int id : bad )
        kill( id );
}

/// The search runs from one pad to the other and takes the way with the fewest corners, not the first place it meets
/// its own net.  So a route can reach its pad by running along a track that pad already has (copper laid twice), or
/// back across it (a track crossing its own net).  Once everything is laid and checked, each route is cut back to
/// where it first meets the tree of the pad it goes to, and to where it last leaves the tree of the pad it comes from:
/// the rest of it joins nothing that is not joined already.  Only copper is taken away, so no rule can break.
void Router::joinOwn()
{
    JsMap<std::string, std::vector<ConnP>> byNet;

    for( const ConnP& c : conns )
    {
        if( c->nodes )
            byNet.at( c->net ).push_back( c );
    }

    struct PIECE
    {
        ObstacleP o;
        Pt        from{}, to{};
        int       l = 0;
        double    t0 = 0, len = 0;
    };

    struct HIT
    {
        double t;
        Pt     p;
    };

    // a route cut back to end on another one hangs on it from then on, like one laid to land on it: the other may not
    // be cut back past that place (two routes sharing their last stretch into a pad would each leave it to the other)
    std::map<const Conn*, std::set<const Conn*>> hungOn;

    for( auto& [netKey, list] : byNet )
    {
        const NetInfoP net = netOf( netKey );

        if( list.size() < 2 || net->zoneCells || kindOf( netKey ) == "rf" )
            continue;

        for( const ConnP& c : list )
        {
            if( c->pair || c->zoneEnd || c->stitch || c->planeOnly || c->ends || !c->nodes )
                continue;

            // the net without this route falls into two sides
            std::unordered_map<int, int> parent;

            auto find = [&]( int i )
            {
                int r = i;

                for( ;; )
                {
                    auto it = parent.find( r );

                    if( it == parent.end() || it->second == r )
                        break;

                    r = it->second;
                }

                return r;
            };

            for( const ConnP& d : net->conns )
            {
                if( d->nodes && d != c )
                {
                    const int x = find( d->a->cluster ), y = find( d->b->cluster );

                    if( x != y )
                        parent[x] = y;
                }
            }

            const int sideA = find( c->a->cluster ), sideB = find( c->b->cluster );

            if( sideA == sideB )
                continue;

            // its tracks in order, from one end to the other
            std::vector<ObstacleP> segs;

            for( const ObstacleP& o : c->shapes )
            {
                if( o->shape->t == Shape::SEG )
                    segs.push_back( o );
            }

            if( segs.empty() )
                continue;

            JsMap<std::string, std::vector<int>> inc;

            for( size_t i = 0; i < segs.size(); i++ )
            {
                inc.at( key4( segs[i]->shape->a ) ).push_back( (int) i );
                inc.at( key4( segs[i]->shape->b ) ).push_back( (int) i );
            }

            std::vector<std::string> tips;
            bool                     fork = false;

            for( auto& [k, l] : inc )
            {
                if( l.size() == 1 )
                    tips.push_back( k );

                if( l.size() > 2 )
                    fork = true;
            }

            if( tips.size() != 2 || fork )
                continue;

            std::vector<PIECE>      chain;
            std::unordered_set<int> used;
            std::string             at = tips[0];
            double                  t = 0;

            for( ;; )
            {
                int                     i = -1;
                const std::vector<int>* l = inc.get( at );

                if( l )
                {
                    for( int x : *l )
                    {
                        if( !used.count( x ) )
                        {
                            i = x;
                            break;
                        }
                    }
                }

                if( i < 0 )
                    break;

                used.insert( i );
                const Shape& sh = *segs[i]->shape;
                const bool   fwd = key4( sh.a ) == at;
                const Pt     from = fwd ? sh.a : sh.b, to = fwd ? sh.b : sh.a;
                const double len = jsHypot( to[0] - from[0], to[1] - from[1] );
                chain.push_back( { segs[i], from, to, segs[i]->layers[0], t, len } );
                t += len;
                at = key4( to );
            }

            if( used.size() != segs.size() )
                continue;

            const double total = t;
            const Pt     E0 = chain[0].from, E1 = chain.back().to;
            const int    side0 = same( E0, c->a->p ) ? sideA : same( E0, c->b->p ) ? sideB : same( E1, c->a->p ) ? sideB : same( E1, c->b->p ) ? sideA : -1;

            if( side0 < 0 )
                continue;

            const int side1 = side0 == sideA ? sideB : sideA;
            // where it touches the other routes of its net, and where another route ends on it (that one hangs on it)
            double              head = 0, tail = total;
            std::optional<Pt>   headAt, tailAt;
            const Conn*         headBy = nullptr;
            const Conn*         tailBy = nullptr;
            std::vector<double> holds;
            bool                unknown = false;

            for( const ConnP& d : list )
            {
                if( d == c || !d->nodes )
                    continue;

                const int  sd = find( d->a->cluster );
                const auto hd = hungOn.find( d.get() );
                const bool hangs = d->landed == c->id || ( hd != hungOn.end() && hd->second.count( c.get() ) );
                bool       seen = false;

                if( d->pair )
                {
                    if( hangs )
                        unknown = true;

                    continue;
                }

                for( const ObstacleP& q0 : d->shapes )
                {
                    if( q0->shape->t != Shape::SEG )
                        continue;

                    const Shape& q = *q0->shape;
                    Shape        line = q;
                    line.r = 0;

                    for( size_t i = 0; i < chain.size(); i++ )
                    {
                        const PIECE& pc = chain[i];

                        if( pc.l != q0->layers[0] || pc.len < 1e-6 )
                            continue;

                        std::vector<HIT> hits;

                        if( orient( pc.from, pc.to, q.a ) * orient( pc.from, pc.to, q.b ) < -1e-12
                            && orient( q.a, q.b, pc.from ) * orient( q.a, q.b, pc.to ) < -1e-12 )   // they cross
                        {
                            const double d1 = orient( q.a, q.b, pc.from ), d2 = orient( q.a, q.b, pc.to ), f = d1 / ( d1 - d2 );
                            hits.push_back( { pc.t0 + f * pc.len,
                                              { r6( pc.from[0] + ( pc.to[0] - pc.from[0] ) * f ), r6( pc.from[1] + ( pc.to[1] - pc.from[1] ) * f ) } } );
                        }

                        if( i + 1 < chain.size() && pointGap( line, pc.to[0], pc.to[1] ) <= 1e-4 )
                            hits.push_back( { pc.t0 + pc.len, pc.to } );   // a bend of it lies on the other track

                        const Shape mine = Shape::Seg( pc.from, pc.to, 0 );

                        for( const Pt& e : { q.a, q.b } )
                        {
                            if( pointGap( mine, e[0], e[1] ) <= 1e-4 && !same( e, pc.from ) && !same( e, pc.to ) )
                                hits.push_back( { pc.t0 + jsHypot( e[0] - pc.from[0], e[1] - pc.from[1] ), e } );   // the other track ends on it
                        }

                        for( const HIT& h : hits )
                        {
                            if( h.t < 1e-3 || h.t > total - 1e-3 )
                                continue;

                            if( hangs )
                            {
                                holds.push_back( h.t );
                                seen = true;
                                continue;
                            }

                            if( sd == side1 && h.t < tail )
                            {
                                tail = h.t;
                                tailAt = h.p;
                                tailBy = d.get();
                            }

                            if( sd == side0 && h.t > head )
                            {
                                head = h.t;
                                headAt = h.p;
                                headBy = d.get();
                            }
                        }
                    }
                }

                if( hangs && !seen )
                    unknown = true;
            }

            if( unknown || ( !headAt && !tailAt ) )
                continue;

            if( headAt && std::any_of( holds.begin(), holds.end(), [&]( double h ) { return h < head + 1e-4; } ) )
            {
                head = 0;
                headAt.reset();
            }

            if( tailAt && std::any_of( holds.begin(), holds.end(), [&]( double h ) { return h > tail - 1e-4; } ) )
            {
                tail = total;
                tailAt.reset();
            }

            if( ( !headAt && !tailAt ) || head >= tail - 1e-3 )
                continue;

            // keep what lies between the two places
            std::vector<ObstacleP> kept;

            for( const PIECE& pc : chain )
            {
                const double a = std::max( head, pc.t0 ), b = std::min( tail, pc.t0 + pc.len );

                if( b - a < 1e-4 )
                    continue;

                auto at2 = [&]( double tt ) -> Pt
                {
                    if( tt <= pc.t0 + 1e-9 )
                        return pc.from;

                    if( tt >= pc.t0 + pc.len - 1e-9 )
                        return pc.to;

                    if( tt == head && headAt )
                        return *headAt;

                    if( tt == tail && tailAt )
                        return *tailAt;

                    return { r6( pc.from[0] + ( pc.to[0] - pc.from[0] ) * ( tt - pc.t0 ) / pc.len ),
                             r6( pc.from[1] + ( pc.to[1] - pc.from[1] ) * ( tt - pc.t0 ) / pc.len ) };
                };

                ObstacleP o = std::make_shared<Obstacle>( *pc.o );
                Shape     sh = *pc.o->shape;
                sh.a = at2( a );
                sh.b = at2( b );
                o->shape = mk( sh );
                kept.push_back( o );
            }

            std::unordered_map<std::string, double> viaAt;

            for( size_t i = 0; i + 1 < chain.size(); i++ )
            {
                if( chain[i].l != chain[i + 1].l )
                    viaAt[key4( chain[i].to )] = chain[i].t0 + chain[i].len;
            }

            auto stays = [&]( double x, double y )
            {
                auto it = viaAt.find( key4( { x, y } ) );
                return it == viaAt.end() || ( it->second > head + 1e-4 && it->second < tail - 1e-4 );
            };

            place( *c, -1 );

            for( const ObstacleP& o : c->shapes )
            {
                if( o->shape->t != Shape::SEG && ( o->shape->t != Shape::CIRCLE || stays( o->shape->x, o->shape->y ) ) )
                    kept.push_back( o );
            }

            c->shapes = kept;
            std::vector<int> vias;

            for( int gi : c->viaCells )
            {
                const Pt p = mm( gi % G.W, gi / G.W );

                if( stays( p[0], p[1] ) )
                    vias.push_back( gi );
            }

            c->viaCells = vias;
            place( *c, 1 );
            stat.joinedOwn++;

            for( const Conn* by : { headAt ? headBy : nullptr, tailAt ? tailBy : nullptr } )
            {
                if( by )
                    hungOn[c.get()].insert( by );
            }
        }
    }
}

/// Ground vias beside high-frequency tracks and their layer changes.  Each one sits in the ground pour on at least two
/// layers (else it would join nothing), keeps every clearance in the exact check, and stays a hole's width from the
/// other ground vias.
void Router::fence()
{
    const int    GW = G.W;
    const double spacing = std::max( 0.6, opts.fenceSpacing && *opts.fenceSpacing ? *opts.fenceSpacing : 2 );
    std::set<std::string> named( opts.fenceNets.begin(), opts.fenceNets.end() );

    auto wantFence = [&]( const std::string& n ) { return named.count( n ) || kindOf( n ) == "rf"; };
    auto wantRet = [&]( const std::string& n ) { return !( opts.fenceReturnVias && !*opts.fenceReturnVias ) && ( wantFence( n ) || kindOf( n ) == "fast" ); };

    JsMap<std::string, std::vector<ConnP>> fnets;

    for( const ConnP& c : conns )
    {
        if( c->nodes && ( wantFence( c->net ) || ( wantRet( c->net ) && !c->viaCells.empty() ) ) )
            fnets.at( c->net ).push_back( c );
    }

    if( !fnets.size() )
        return;

    auto cover = []( const NetInfo& n )
    {
        int t = 0;

        for( const U8& mp : n.pour->mask )
            t += mp.empty() ? 0 : 1;

        return t;
    };

    std::vector<NetInfoP> grounds;

    for( const NetInfoP& n : nets )
    {
        if( n->pour && Rx( n->key, R"((^|\/)[ADP]?(GND|VSS)\w*$)" ) && cover( *n ) >= 2 )
            grounds.push_back( n );
    }

    jsSort( grounds.begin(), grounds.end(), [&]( const NetInfoP& a, const NetInfoP& b ) { return cover( *a ) > cover( *b ); } );

    if( grounds.empty() )
    {
        for( auto& [n, list] : fnets )
        {
            FenceReport rep;
            rep.net = n; rep.spacing = spacing; rep.note = "the board has no ground pour on two layers for the vias to join";
            fenceReports.push_back( rep );
        }

        return;
    }

    const NetInfoP    gnd = grounds[0];
    const Pour&       pour = *gnd->pour;
    const RuleClassP  cls = gnd->cls;
    const std::string pkey = "pour/" + num( pour.width ) + "/" + num( pour.clr );
    RuleClassP        pcls;

    if( RuleClassP* have = G.classes.get( pkey ) )
    {
        pcls = *have;
    }
    else
    {
        pcls = buildClass( G, pkey, pour.width, pour.clr, cls->viaD, cls->viaDrill, "", true, false );

        for( const ConnP& c : conns )
        {
            if( c->nodes )
            {
                for( const ObstacleP& sh : c->shapes )
                    stampClass( G, *pcls, *sh, 1, false );
            }
        }
    }

    std::vector<Pt> holes;

    if( const std::vector<ObstacleP>* list = G.obstacles.get( gnd->key ) )
    {
        for( const ObstacleP& ob : *list )
        {
            if( ob->thru )
                holes.push_back( *ob->thru );
        }
    }

    for( const ConnP& c : gnd->conns )
    {
        if( c->nodes )
        {
            for( int gi : c->viaCells )
                holes.push_back( mm( gi % GW, gi / GW ) );
        }
    }

    const double     apart = cls->viaD + 0.25, r = cls->viaD / 2;
    std::vector<int> all;

    for( size_t i = 0; i < G.layers.size(); i++ )
        all.push_back( (int) i );

    lift( *gnd, 1, cls );
    lift( *gnd, 1, pcls );
    cur.reset();
    curSoft = false;

    auto tryAt = [&]( double x, double y )
    {
        const int ix = (int) jsRound( ( x - G.ox ) / G.g ), iy = (int) jsRound( ( y - G.oy ) / G.g );

        if( ix < 1 || iy < 1 || ix >= GW - 1 || iy >= G.H - 1 )
            return false;

        const int gi = iy * GW + ix;

        if( !viaFits( G, cls->vfull, gi ) )
            return false;

        int n = 0;

        for( size_t l = 0; l < pour.mask.size(); l++ )
        {
            const U8& mp = pour.mask[l];

            if( !mp.empty() && mp[gi] && !pcls->full[l][gi] )
                n++;
        }

        if( n < 2 )
            return false;

        const Pt p = mm( ix, iy );

        for( const Pt& h : holes )
        {
            if( jsHypot( h[0] - p[0], h[1] - p[1] ) < apart )
                return false;
        }

        const Shape shape = Shape::Circle( p[0], p[1], r );

        for( int l : all )
        {
            if( !clearOf( shape, l, gnd->key, cls->clr ) )
                return false;
        }

        holes.push_back( p );
        fenceVias.push_back( { p, gnd->key, cls } );
        ObstacleP ob = std::make_shared<Obstacle>();
        ob->net = gnd->key; ob->layers = all; ob->shape = mk( shape ); ob->clr = cls->clr;
        fenceShapes.push_back( ob );
        return true;
    };

    for( auto& [net, list] : fnets )
    {
        FenceReport rep;
        rep.net = net; rep.ground = gnd->key; rep.spacing = spacing;
        int          wanted = 0;
        const double clr = std::max( { list[0]->cls->clr, cls->clr, pour.clr } );

        if( wantFence( net ) )
        {
            for( const ConnP& c : list )
            {
                double carry = spacing / 2;

                for( const ObstacleP& sh : c->shapes )
                {
                    const Shape& g = *sh->shape;

                    if( g.t != Shape::SEG )
                        continue;

                    const double dx = g.b[0] - g.a[0], dy = g.b[1] - g.a[1], len = jsHypot( dx, dy );

                    if( len < 1e-6 )
                        continue;

                    const double ux = dx / len, uy = dy / len;
                    const double off = g.r + clr + r + G.g;
                    const double tries[5][2] = { { 0, 0 }, { 0, G.g * 2 }, { spacing / 4, 0 }, { -spacing / 4, 0 }, { 0, G.g * 4 } };

                    for( double t = carry; t <= len; t += spacing )
                    {
                        for( int sgn : { 1, -1 } )
                        {
                            wanted++;
                            const double bx = g.a[0] + ux * t, by = g.a[1] + uy * t;

                            for( const auto& tr : tries )
                            {
                                const double dt = tr[0], extra = tr[1];

                                if( tryAt( bx + ux * dt - uy * sgn * ( off + extra ), by + uy * dt + ux * sgn * ( off + extra ) ) )
                                {
                                    rep.fence++;
                                    break;
                                }
                            }
                        }
                    }

                    carry = std::fmod( carry - len, spacing );

                    if( carry < 0 )
                        carry += spacing;
                }
            }
        }

        if( wantRet( net ) )
        {
            for( const ConnP& c : list )
            {
                for( int gi : c->viaCells )
                {
                    const Pt     v = mm( gi % GW, gi / GW );
                    const double d0 = c->cls->viaD / 2 + clr + r + G.g;
                    bool         done = false;

                    for( double d : { d0, d0 + 2 * G.g, d0 + 0.4, d0 + 0.8 } )
                    {
                        for( int k = 0; k < 8 && !done; k++ )
                        {
                            const double a = k * M_PI / 4;

                            if( tryAt( v[0] + jsCos( a ) * d, v[1] + jsSin( a ) * d ) )
                                done = true;
                        }

                        if( done )
                            break;
                    }

                    if( done )
                        rep.returns++;
                    else
                        rep.note = std::string( "no room in the ground pour beside " ) + ( rep.note && !rep.note->empty() ? "some layer changes" : "a layer change" );
                }
            }
        }

        if( wantFence( net ) && rep.fence < wanted )
        {
            rep.note = ( rep.note && !rep.note->empty() ? *rep.note + "; " : std::string() ) + std::to_string( wanted - rep.fence ) + " of "
                       + std::to_string( wanted ) + " fence positions had no room or no ground pour on two layers";
        }

        fenceReports.push_back( rep );
    }

    lift( *gnd, -1, pcls );
    lift( *gnd, -1, cls );

    for( auto& [key, c] : G.classes )
    {
        for( const ObstacleP& ob : fenceShapes )
            stampClass( G, *c, *ob, 1, false );
    }
}

/// The pours option's vias (ar_pours.cpp plans them as opts.pourVias): for each net poured on two or more layers, as
/// many vias beside each pad that carries a current as the current needs (the via array where the current changes
/// layer), then a stitching grid over the pour.  A via goes only where the net's pour fills on two layers or more and
/// it keeps clear of everything else (the same test as fence()'s vias).
void Router::pourStitch()
{
    const int GW = G.W;

    for( const PourViaPlan& plan : opts.pourVias )
    {
        const NetInfoP net = netOf( plan.net );
        std::array<int, 3> count{ 0, 0, 0 };

        for( const auto& pd : plan.pads )
            count[1] += pd.second;

        if( !net || !net->pour )
        {
            pourViaCount.set( plan.net, count );
            continue;
        }

        const Pour&       pour = *net->pour;
        const RuleClassP  cls = net->cls;
        const std::string pkey = "pour/" + num( pour.width ) + "/" + num( pour.clr );
        RuleClassP        pcls;

        if( RuleClassP* have = G.classes.get( pkey ) )
        {
            pcls = *have;
        }
        else
        {
            pcls = buildClass( G, pkey, pour.width, pour.clr, cls->viaD, cls->viaDrill, "", true, false );

            for( const ConnP& c : conns )
            {
                if( c->nodes )
                {
                    for( const ObstacleP& sh : c->shapes )
                        stampClass( G, *pcls, *sh, 1, false );
                }
            }
        }

        std::vector<Pt> holes;

        if( const std::vector<ObstacleP>* list = G.obstacles.get( net->key ) )
        {
            for( const ObstacleP& ob : *list )
            {
                if( ob->thru )
                    holes.push_back( *ob->thru );
            }
        }

        for( const ConnP& c : net->conns )
        {
            if( c->nodes )
            {
                for( int gi : c->viaCells )
                    holes.push_back( mm( gi % GW, gi / GW ) );
            }
        }

        for( const FenceVia& v : fenceVias )
            holes.push_back( v.p );

        for( const FenceVia& v : pourViaList )
            holes.push_back( v.p );

        const double     apart = cls->viaD + std::max( 0.25, s.minHoleToHole ), r = cls->viaD / 2;
        std::vector<int> all;

        for( size_t i = 0; i < G.layers.size(); i++ )
            all.push_back( (int) i );

        lift( *net, 1, cls );
        lift( *net, 1, pcls );
        cur.reset();
        curSoft = false;
        std::vector<ObstacleP> added;

        auto tryAt = [&]( double x, double y )
        {
            const int ix = (int) jsRound( ( x - G.ox ) / G.g ), iy = (int) jsRound( ( y - G.oy ) / G.g );

            if( ix < 1 || iy < 1 || ix >= GW - 1 || iy >= G.H - 1 )
                return false;

            const int gi = iy * GW + ix;

            if( ( !G.outside.empty() && G.outside[gi] ) || !viaFits( G, cls->vfull, gi ) || ( !G.noVia.empty() && G.noVia[gi] ) )
                return false;

            int n = 0;

            for( size_t l = 0; l < pour.mask.size(); l++ )
            {
                const U8& mp = pour.mask[l];

                if( !mp.empty() && mp[gi] && !pcls->full[l][gi] )
                    n++;
            }

            if( n < 2 )
                return false;

            const Pt p = mm( ix, iy );

            for( const Pt& h : holes )
            {
                if( jsHypot( h[0] - p[0], h[1] - p[1] ) < apart )
                    return false;
            }

            const Shape shape = Shape::Circle( p[0], p[1], r );

            for( int l : all )
            {
                if( !clearOf( shape, l, net->key, cls->clr ) )
                    return false;
            }

            for( const ObstacleP& o : added )
            {
                if( jsHypot( o->shape->x - p[0], o->shape->y - p[1] ) < apart )
                    return false;
            }

            holes.push_back( p );
            pourViaList.push_back( { p, net->key, cls } );
            ObstacleP ob = std::make_shared<Obstacle>();
            ob->net = net->key; ob->layers = all; ob->shape = mk( shape ); ob->clr = cls->clr; ob->thru = p;
            added.push_back( ob );
            return true;
        };

        // the via arrays first: rings round each place where the current changes layer, nearest first
        for( size_t k = 0; k < plan.pads.size(); k++ )
        {
            const Pt     c = plan.pads[k].first;
            const int    want = plan.pads[k].second;
            const double R = k < plan.padR.size() ? plan.padR[k] : 0;
            int          got = 0;

            for( int ring = 0; ring < 6 && got < want; ring++ )
            {
                const double d = R + r + cls->clr * 0.5 + ring * ( cls->viaD * 0.6 + 0.1 );
                const int    steps = std::max( 8, (int) std::ceil( 2 * M_PI * d / ( cls->viaD + 0.3 ) ) );

                for( int a = 0; a < steps && got < want; a++ )
                {
                    const double t = 2 * M_PI * a / steps + ( ring % 2 ? M_PI / steps : 0 );

                    if( tryAt( c[0] + jsCos( t ) * d, c[1] + jsSin( t ) * d ) )
                        got++;
                }
            }

            count[0] += got;
        }

        // then the stitching grid, rows staggered by half a step
        if( plan.spacing > 0 )
        {
            const double sp = std::max( plan.spacing, cls->viaD * 2 );
            const double x0 = G.ox + G.g, y0 = G.oy + G.g, x1 = G.ox + G.g * ( GW - 2 ), y1 = G.oy + G.g * ( G.H - 2 );
            int          row = 0;

            for( double y = y0 + sp / 2; y <= y1; y += sp * 0.866, row++ )
            {
                for( double x = x0 + sp / 2 + ( row % 2 ? sp / 2 : 0 ); x <= x1; x += sp )
                {
                    if( stopped )
                        break;

                    if( tryAt( x, y ) )
                        count[2]++;
                }
            }
        }

        lift( *net, -1, pcls );
        lift( *net, -1, cls );

        for( auto& [key, c] : G.classes )
        {
            for( const ObstacleP& ob : added )
                stampClass( G, *c, *ob, 1, false );
        }

        for( const ObstacleP& ob : added )
            fenceShapes.push_back( ob );

        pourViaCount.set( plan.net, count );
    }
}


/// Why each connection that is still open failed: what is in its way, or that there is no way at all.
void Router::explain()
{
    for( size_t ci = 0; ci < conns.size(); ci++ )
    {
        const ConnP c = conns[ci];

        if( c->nodes || c->moot )
            continue;

        Explain rep;

        auto done = [&]() { reports.set( c->id, rep ); };

        if( c->why && *c->why == "budget" )
        {
            rep.reason = "budget";
            rep.detail = "the run stopped before this connection was tried";
            done();
            continue;
        }

        if( c->pairOnly && !opts.splitPairs )
        {
            rep.reason = "blocked";
            rep.detail = "a differential pair is only laid as one coupled run, and " + *c->pairOnly
                         + ": make room along its path (move or turn the parts in the way), or route it by hand";
            done();
            continue;
        }

        if( c->why && *c->why == "rule" )
        {
            rep.reason = "rule";
            const std::string* o = ruleHit.get( c->id );
            rep.hasBlockedBy = true;

            if( o && !o->empty() )
                rep.nets = { *o };

            rep.detail = "the route found did not keep its clearance in the exact check";
            done();
            continue;
        }

        const NetInfoP net = netOf( c->net );
        const Guide&   gd = net->guide;
        lift( *net, 1, c->cls );
        cur = c;
        curSoft = true;
        const bool end0 = !!access( *c->a, c->cls->fixed ), end1 = !!access( *c->b, c->cls->fixed );
        lift( *net, -1, c->cls );
        const std::optional<Found> soft = find( c, true );

        if( !soft && ( !end0 || !end1 ) )   // is it the rules themselves that close the pad in?
        {
            const AnchorP e = !end0 ? c->a : c->b;
            Why           why;
            bool          shut = !!e->axis;

            if( e->axis )
            {
                for( int sgn : { 1, -1 } )
                {
                    for( int l : e->layers )
                    {
                        if( G.routable[l] )
                        {
                            cur = c;
                            curSoft = true;

                            if( clearOf( Shape::Seg( e->p, { e->p[0] + ( *e->axis )[0] * 0.3 * sgn, e->p[1] + ( *e->axis )[1] * 0.3 * sgn }, c->cls->width / 2 ), l,
                                         c->net, c->cls->clr, &why ) )
                                shut = false;
                        }
                    }
                }
            }

            if( shut && why.need )
            {
                rep.reason = "rule";
                rep.hasBlockedBy = true;

                if( !why.net.empty() )
                    rep.nets = { why.net };

                rep.detail = "a " + num( c->cls->width ) + " mm track cannot leave " + padName( e->p ) + ": it would pass " + jsToFixed( why.gap, 3 )
                             + " mm from " + ( !why.net.empty() ? why.net : std::string( "its neighbour" ) ) + " where " + jsToFixed( why.need, 3 )
                             + " mm is required — relax that clearance or the minimum track width";
                done();
                continue;
            }
        }

        if( !soft )
        {
            rep.reason = "no-room";
            rep.detail = !end0 || !end1 ? "no free way out of " + padName( !end0 ? c->a->p : c->b->p )
                                        : std::string( "no path past the copper, holes, keep-outs and edges already on the board" )
                                                  + ( gd.hasAllowed || !gd.avoid.empty() || gd.maxVias < INF || !gd.allowVias
                                                              ? " within the plan's limits for this net"
                                                              : "" );
            done();
            continue;
        }

        const std::vector<ConnP> bl = blockers( *c, soft->res );
        rep.reason = "blocked";
        rep.hasBlockedBy = true;

        for( const ConnP& b : bl )
        {
            if( std::find( rep.nets.begin(), rep.nets.end(), b->net ) == rep.nets.end() )
                rep.nets.push_back( b->net );
        }

        rep.detail = !bl.empty() ? "routes laid earlier in this run are in the way" : "too tight for a track of this width between the routes laid earlier";
        done();
    }
}

GroupReport Router::groupReport()
{
    GroupReport rep;

    for( const ConnP& c : conns )
    {
        if( c->moot && !c->nodes )
            continue;

        if( groupFor( *c ).empty() || c->len > GROUP_REACH * 2 )
            continue;

        rep.inside++;

        if( c->nodes )
        {
            rep.insideRouted++;
            rep.insideVias += (int) c->viaCells.size();
        }
    }

    for( const ConnP& c : conns )
    {
        if( ( isCritical( c->net, kindOf( c->net ) ) || netOf( c->net )->guide.rank < INF )
            && std::find( rep.critical.begin(), rep.critical.end(), c->net ) == rep.critical.end() )
            rep.critical.push_back( c->net );
    }

    JsMap<std::string, std::vector<std::string>> members;

    for( auto& [ref, g] : groupOf )
        members.at( g ).push_back( ref );

    for( auto& [g, refs] : members )
    {
        if( refs.size() >= 2 )
            rep.members.set( g, refs );
    }

    rep.clusters = (int) rep.members.size();
    return rep;
}

std::optional<DomainReport> Router::domainReport()
{
    if( !domains || !*domains )
        return std::nullopt;

    DomainReport rep;

    for( auto& [n, list] : G.obstacles )
    {
        if( n.empty() )
            continue;

        const std::string k = kindOf( n );

        if( k != "digital" && k != "supply" )
            rep.kinds.set( n, k );
    }

    rep.quiet = sepQuietGap;
    rep.noisy = sepNoisyGap;
    rep.relaxed = relaxed.values();
    return rep;
}

} // namespace AR
} // namespace ANALYSIS
