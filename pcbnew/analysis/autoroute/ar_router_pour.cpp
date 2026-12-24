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

// router/route.ts, lines 2366 to 2519: drops into a plane instead of long supply tracks, how a pour really falls once
// tracks cut it, stitching what was cut off, and widening.

#include <unordered_set>
#include "ar_router.h"
#include "ar_router_util.h"
#include <array>
#include <map>
#include <set>
#include <cmath>

namespace ANALYSIS
{
namespace AR
{

namespace
{

struct Old
{
    NodesP                                     nodes;
    std::vector<ObstacleP>                     shapes;
    std::vector<int>                           viaCells;
    int                                        landed = -1;
    std::optional<Features>                    feat;
    std::vector<Stub>                          stubs;
    bool                                       zoneEnd = false;
    std::optional<std::pair<AnchorP, AnchorP>> ends;
    AnchorP                                    a, b;
    std::optional<std::string>                 why;
};

Old save( const Conn& c )
{
    return { c.nodes, c.shapes, c.viaCells, c.landed, c.feat, c.stubs, c.zoneEnd, c.ends, c.a, c.b, c.why };
}

void restore( Conn& c, const Old& o, bool why )
{
    c.nodes = o.nodes; c.shapes = o.shapes; c.viaCells = o.viaCells; c.landed = o.landed; c.feat = o.feat; c.stubs = o.stubs; c.zoneEnd = o.zoneEnd;
    c.ends = o.ends; c.a = o.a; c.b = o.b;

    if( why )
        c.why = o.why;
}

int grpOf( const Anchor& a )
{
    return a.grp ? *a.grp : 0;
}

} // namespace

/// A supply track that runs a long way between two pads of a net that has an inner plane is taken up again when each
/// pad can drop into the plane through a via beside it, as the owner's boards do (Ember's +3.3V: 79 mm of track by
/// hand where the router laid 194).  Done after every connection is routed, so it only ever frees room.
void Router::planeShortcuts( const std::function<bool()>& timeUp )
{
    const double LONG = 4;

    auto lenOf_ = []( const Conn& c ) { return c.feat ? c.feat->length : c.len; };

    for( size_t ni = 0; ni < nets.size(); ni++ )
    {
        const NetInfoP net = nets[ni];

        if( !net->drop || timeUp() )
            continue;

        const auto         drop = net->drop;
        std::vector<ConnP> order;

        for( const ConnP& c : net->conns )
        {
            if( c->nodes && !c->stitch )
                order.push_back( c );
        }

        jsSort( order.begin(), order.end(), [&]( const ConnP& a, const ConnP& b ) { return lenOf_( *a ) > lenOf_( *b ); } );

        for( const ConnP& c : order )
        {
            if( timeUp() )
                break;

            if( !c->nodes || c->moot || c->pair || c->partner || c->a->plane || c->b->plane )
                continue;

            const double len = lenOf_( *c );

            if( len < LONG )
                continue;

            const AnchorP da = drop( c->a ), db = drop( c->b );

            if( !da || !db )
                continue;

            const int pl = da->layers[0];

            if( !net->pour || net->pour->mask[pl].empty() || net->zoneCluster < 0 )
                continue;

            // the track and every branch that lands on it come up together; the branches are laid again afterwards
            std::vector<ConnP> tree;

            std::function<void( const ConnP& )> walk = [&]( const ConnP& x )
            {
                tree.push_back( x );

                for( size_t i = 0; i < conns.size(); i++ )
                {
                    const ConnP o = conns[i];

                    if( o->nodes && o->landed == x->id && std::find( tree.begin(), tree.end(), o ) == tree.end() )
                        walk( o );
                }
            };

            walk( c );

            if( std::any_of( tree.begin(), tree.end(), []( const ConnP& x ) { return x->pair || x->partner; } ) )
                continue;

            std::vector<Old> olds;
            double           before = 0;

            for( const ConnP& x : tree )
            {
                olds.push_back( save( *x ) );
                before = before + lenOf_( *x );
            }

            // a way down must really reach the plane through its one via: a track of the net on the pad's layer may
            // hang on a top pour that never fills that far
            rip( c );
            std::vector<ConnP> made;
            bool               ok = true;
            double             after = 0;
            const std::pair<AnchorP, AnchorP> downs[2] = { { olds[0].ends ? olds[0].ends->first : olds[0].a, da },
                                                           { olds[0].ends ? olds[0].ends->second : olds[0].b, db } };

            for( const auto& [a, d] : downs )
            {
                // the plane only, through one via: a pour or a track of the net on the pad's own layer may hang on a
                // fill that never reaches it
                const ConnP h = adhoc( c->net, *a, *d );
                h->id = (int) conns.size();
                h->cls = c->cls;
                h->a->cluster = a->cluster;
                h->b->cluster = net->zoneCluster;
                h->planeOnly = pl;
                const std::optional<Found> f = find( h, false );   // pad to plane: the plane is the net's poured island
                // a way down that runs along the plane's own layer would cut the plane: only the via may touch it
                double onPlane = 0;

                if( f )
                {
                    const std::vector<Node>& ns = f->res.nodes;

                    for( size_t i = 1; i < ns.size(); i++ )
                        onPlane = onPlane + ( ns[i].l == pl && ns[i - 1].l == pl ? jsHypot( ns[i].ix - ns[i - 1].ix, ns[i].iy - ns[i - 1].iy ) * G.g : 0 );
                }

                if( !f || onPlane > 0.3 || f->res.feat.vias > 1 || !( f->res.nodes.back().l == pl && f->res.feat.vias == 1 ) )
                {
                    ok = false;
                    break;
                }

                conns.push_back( h );
                net->conns.push_back( h );
                commit( h, *f );
                made.push_back( h );
                after += lenOf_( *h );
            }

            if( ok )
            {
                std::vector<ConnP> rest( tree.begin() + 1, tree.end() );
                jsSort( rest.begin(), rest.end(), []( const ConnP& p, const ConnP& q ) { return p->len < q->len; } );

                for( const ConnP& x : rest )
                {
                    if( x->nodes )
                    {
                        after += lenOf_( *x );
                        continue;
                    }

                    const std::optional<Found> f = find( x, false );

                    if( !f )
                    {
                        ok = false;
                        break;
                    }

                    commit( x, *f );
                    after += lenOf_( *x );
                }
            }

            if( ok && after < before * 0.6 )
            {
                // the vias must land in the plane's main body as it will really fill, not in a piece cut off by other copper
                const std::optional<PourState> st = pourState( *net );

                if( !st || std::any_of( made.begin(), made.end(), [&]( const ConnP& h ) { return st->connRoot( h.get() ) != st->main; } ) )
                    ok = false;
            }

            if( ok && after < before * 0.6 )
            {
                c->moot = true;
                stat.planeShortcuts++;
                continue;
            }

            // put everything back as it was
            for( const ConnP& x : tree )
            {
                if( x->nodes )
                    rip( x );
            }

            for( const ConnP& h : made )
            {
                if( h->nodes )
                    rip( h );
            }

            for( const ConnP& h : made )
            {
                conns.erase( std::find( conns.begin(), conns.end(), h ) );
                net->conns.erase( std::find( net->conns.begin(), net->conns.end(), h ) );
            }

            for( size_t k = 0; k < tree.size(); k++ )
            {
                if( tree[k]->nodes )
                    rip( tree[k] );

                restore( *tree[k], olds[k], true );
            }

            for( const ConnP& x : tree )
                place( *x, 1 );
        }
    }
}

// ------------------------------------------------------------------ copper pours

int PourState::root( int g ) const
{
    while( parent[g] != g )
    {
        parent[g] = parent[parent[g]];
        g = parent[g];
    }

    return g;
}

int PourState::connRoot( const Conn* c ) const
{
    auto it = node.find( c );
    return it != node.end() ? root( it->second ) : -1;
}

/// How a net's pour really falls once it is filled: the pour is cut into pieces by the other nets' copper, and a pad or
/// a track end that sits in a piece is joined only to what else sits in that piece.  Returns which of the net's
/// original islands end up joined (through pour pieces and this run's tracks), and the pieces of the main body.
/// route.ts cosSin: cos and sin of a whole number of degrees, exact at the quarter turns (EDA_ANGLE::Cos / Sin).
static std::array<double, 2> cosSin( double deg )
{
    const double d = std::fmod( std::fmod( deg, 360.0 ) + 360, 360.0 );

    if( d == 0 )   return { 1, 0 };
    if( d == 90 )  return { 0, 1 };
    if( d == 180 ) return { -1, 0 };
    if( d == 270 ) return { 0, -1 };

    const double r = d * M_PI / 180;
    return { jsCos( r ), jsSin( r ) };
}


/// route.ts turn: (x, y) turned by deg the way KiCad turns a pad (RotatePoint).
static Pt turn( double x, double y, double deg )
{
    const auto [c, s] = cosSin( deg );
    return { x * c + y * s, -x * s + y * c };
}


/// route.ts spokeTips: the test points of a pad's four thermal spokes, from its centre
/// (ZONE_FILLER::buildThermalSpokes): where each spoke leaves the pad's unturned box grown by aGrow, the box turned
/// with the pad.  A round pad's spokes are laid at 0 and turned by the spoke angle; any other pad's run at the spoke
/// angle and its quarter turns, cut by the box.
std::vector<Pt> spokeTips( const PadThermal& pd, double aGrow )
{
    const double    hx = pd.w / 2 + aGrow, hy = pd.h / 2 + aGrow;
    std::vector<Pt> out;

    for( int k = 0; k < 4; k++ )
    {
        Pt t;

        if( pd.circle )
        {
            const auto [c, s] = cosSin( k * 90 );
            t = turn( c * hx, s * hy, pd.angle );
        }
        else
        {
            const auto [dx, dy] = cosSin( k * 90 + pd.angle );

            if( dx == 0 )
            {
                t = { 0, dy * hy };
            }
            else if( dy == 0 )
            {
                t = { dx * hx, 0 };
            }
            else
            {
                const double d = std::min( hx / std::abs( dx ), hy / std::abs( dy ) );
                t = { dx * d, dy * d };
            }
        }

        out.push_back( turn( t[0], t[1], pd.rot ) );
    }

    return out;
}


std::optional<PourState> Router::pourState( const NetInfo& net, bool strict )
{
    const int        GW = G.W, GH = G.H, WH = GW * GH;
    const Pour&      pour = *net.pour;
    const RuleClassP nc = net.cls;
    const std::string key = "pour/" + num( pour.width ) + "/" + num( pour.clr );
    RuleClassP        cls;

    if( RuleClassP* have = G.classes.get( key ) )
    {
        cls = *have;
    }
    else
    {
        cls = buildClass( G, key, pour.width, pour.clr, nc->viaD, nc->viaDrill, "", true, false );

        for( const ConnP& o : conns )
        {
            if( o->nodes )
            {
                for( const ObstacleP& sh : o->shapes )
                    stampClass( G, *cls, *sh, 1, false );
            }
        }
    }

    std::vector<std::vector<int>> label( pour.mask.size() );
    int                           pieces = 0;
    // A pad the pour meets with a thermal relief (or not at all) keeps the fill a thermal gap away: its copper and the
    // ring round it are no pour, so the pad joins only what its four spokes reach (ZONE_FILLER::buildThermalSpokes),
    // not every piece that comes near it.  A pad connected solidly is pour like the net's tracks and vias.
    const std::vector<AnchorP>& anchors = net.anchors;
    auto reach = [&]( const Anchor& a ) { return ( a.pad->gap >= 0 ? a.pad->gap : pour.gap ) + pour.width / 2; };

    auto connOf = [&]( const Anchor& a ) -> int
    {
        if( !a.pad || !a.shape )
            return 2;

        const int k = a.pad->conn >= 0 ? a.pad->conn : pour.conn;
        return k == 3 ? ( a.pad->tht ? 1 : 2 ) : k;
    };

    std::vector<U8> block( pour.mask.size() );

    for( const AnchorP& ap : anchors )
    {
        const Anchor& a = *ap;

        if( connOf( a ) == 2 )
            continue;

        const PadThermal& pd = *a.pad;
        const double      rr = reach( a ), R0 = jsHypot( pd.w, pd.h ) / 2 + rr;
        const int x0 = (int) std::max( 0.0, std::floor( ( a.p[0] - R0 - G.ox ) / G.g ) );
        const int x1 = (int) std::min( GW - 1.0, std::ceil( ( a.p[0] + R0 - G.ox ) / G.g ) );
        const int y0 = (int) std::max( 0.0, std::floor( ( a.p[1] - R0 - G.oy ) / G.g ) );
        const int y1 = (int) std::min( GH - 1.0, std::ceil( ( a.p[1] + R0 - G.oy ) / G.g ) );

        for( int l : a.layers )
        {
            if( pour.mask[l].empty() )
                continue;

            U8& b = block[l];

            if( b.empty() )
                b.assign( WH, 0 );

            for( int iy = y0; iy <= y1; iy++ )
            {
                for( int ix = x0; ix <= x1; ix++ )
                {
                    if( pointGap( *a.shape, G.ox + ix * G.g, G.oy + iy * G.g ) < rr )
                        b[iy * GW + ix] = 1;
                }
            }
        }
    }

    lift( net, 1, cls );

    for( size_t l = 0; l < pour.mask.size(); l++ )
    {
        const U8& mask = pour.mask[l];

        if( mask.empty() )
            continue;

        const U16&        free = cls->full[l];
        std::vector<int>& lab = label[l];
        lab.assign( WH, 0 );
        std::vector<int> stack;
        const U8*        blk = block[l].empty() ? nullptr : &block[l];
        std::vector<uint8_t> ok( WH );

        for( int i = 0; i < WH; i++ )
            ok[i] = mask[i] && !free[i] && !( blk && ( *blk )[i] ) ? 1 : 0;

        if( strict )   // KiCad's fill drops necks narrower than its minimum width: a grid's one-cell channel joins nothing
        {
            auto nb = [&]( const std::vector<uint8_t>& a, int i ) -> std::array<uint8_t, 4>
            {
                const int x = i % GW;
                return { (uint8_t) ( x > 0 ? a[i - 1] : 0 ), (uint8_t) ( x < GW - 1 ? a[i + 1] : 0 ), (uint8_t) ( i >= GW ? a[i - GW] : 0 ),
                         (uint8_t) ( i + GW < WH ? a[i + GW] : 0 ) };
            };
            std::vector<uint8_t> er( WH ), op( WH );

            for( int i = 0; i < WH; i++ )
            {
                const auto n = nb( ok, i );
                er[i] = ok[i] && n[0] && n[1] && n[2] && n[3] ? 1 : 0;
            }

            for( int i = 0; i < WH; i++ )
            {
                const auto n = nb( er, i );
                op[i] = ok[i] && ( er[i] || n[0] || n[1] || n[2] || n[3] ) ? 1 : 0;
            }

            ok.swap( op );
        }

        for( int i0 = 0; i0 < WH; i0++ )
        {
            if( !ok[i0] || lab[i0] )
                continue;

            lab[i0] = ++pieces;
            stack.push_back( i0 );

            while( !stack.empty() )
            {
                const int i = stack.back();
                stack.pop_back();
                const int x = i % GW;

                for( int j : { x > 0 ? i - 1 : -1, x < GW - 1 ? i + 1 : -1, i - GW, i + GW } )
                {
                    if( j >= 0 && j < WH && ok[j] && !lab[j] )
                    {
                        lab[j] = pieces;
                        stack.push_back( j );
                    }
                }
            }
        }
    }

    lift( net, -1, cls );
    int                         ng = 0;

    for( const AnchorP& a : anchors )
        ng = std::max( ng, grpOf( *a ) + 1 );

    std::vector<ConnP> routed;

    for( const ConnP& c : net.conns )
    {
        if( c->nodes )
            routed.push_back( c );
    }

    PourState st;
    st.parent.resize( ng + pieces + 1 + routed.size() );

    for( size_t i = 0; i < st.parent.size(); i++ )
        st.parent[i] = (int) i;

    auto find = [&]( int i ) { return st.root( i ); };

    auto join = [&]( int a, int b )
    {
        const int rb = find( b );
        st.parent[find( a )] = rb;
    };

    auto at = [&]( int l, int ix, int iy )
    {
        const std::vector<int>& lab = label[l];
        return !lab.empty() && ix >= 0 && iy >= 0 && ix < GW && iy < GH ? lab[iy * GW + ix] : 0;
    };

    // what touches each piece of fill (pads by index, routes by id): a piece only one pad touches is what KiCad's DRC
    // calls an isolated island, and spokes into it do not count
    std::map<int, std::set<int>> touch;
    auto touched = [&]( int id, int who ) { touch[id].insert( who ); };

    struct Thermal
    {
        AnchorP a;
        int     l;
        std::vector<std::array<int, 3>> tips;
        std::vector<Pt> d;
    };

    std::vector<Thermal> thermal;
    int ai = -1;

    for( const AnchorP& a : anchors )   // a pad joins the piece its copper lies in, or the pieces its thermal spokes reach
    {
        ai++;
        const int k = connOf( *a );

        if( k == 0 )
            continue;

        // on each layer, as KiCad's DRC counts them, fewer spokes than the board's minimum (min_resolved_spokes) are a
        // starved thermal: the pad is not taken as joined there, so it gets a track instead
        if( k == 1 )
        {
            std::vector<std::array<int, 2>> tips;
            const std::vector<Pt>           offs = spokeTips( *a->pad, reach( *a ) + G.g );

            for( const Pt& t : offs )
                tips.push_back( { (int) jsRound( ( a->p[0] + t[0] - G.ox ) / G.g ), (int) jsRound( ( a->p[1] + t[1] - G.oy ) / G.g ) } );

            for( int l : a->layers )
            {
                std::vector<int> ids;

                for( const auto& [ix, iy] : tips )
                {
                    if( const int id = at( l, ix, iy ) )
                        ids.push_back( id );
                }

                if( (int) ids.size() >= s.minResolvedSpokes )
                {
                    for( int id : ids )
                        join( grpOf( *a ), ng + id );
                }

                if( l < (int) label.size() && !label[l].empty() )
                {
                    for( int id : ids )
                        touched( id, ai );

                    Thermal t{ a, l, {}, offs };

                    for( const auto& [ix, iy] : tips )
                        t.tips.push_back( { ix, iy, at( l, ix, iy ) } );

                    thermal.push_back( std::move( t ) );
                }
            }

            continue;
        }

        double r = 0;

        if( a->shape )
        {
            const Shape& sh = *a->shape;

            if( sh.t == Shape::CIRCLE )
            {
                r = sh.r;
            }
            else
            {
                r = std::min( sh.w, sh.h ) / 2;

                if( !r )
                    r = sh.r;
            }
        }

        const int n = (int) std::max( 0.0, std::floor( r / G.g ) );
        const int cx = (int) jsRound( ( a->p[0] - G.ox ) / G.g ), cy = (int) jsRound( ( a->p[1] - G.oy ) / G.g );

        for( int l : a->layers )
        {
            for( int dy = -n; dy <= n; dy++ )
            {
                for( int dx = -n; dx <= n; dx++ )
                {
                    if( dx * dx + dy * dy > n * n )
                        continue;

                    if( const int id = at( l, cx + dx, cy + dy ) )
                    {
                        join( grpOf( *a ), ng + id );
                        touched( id, ai );
                    }
                }
            }
        }
    }

    for( size_t i = 0; i < routed.size(); i++ )
        st.node[routed[i].get()] = ng + pieces + 1 + (int) i;

    JsMap<int, int> owner;

    for( const ConnP& c : routed )
    {
        const int                me = st.node[c.get()];
        const std::vector<Node>& nodes = *c->nodes;
        const Pt                 first = mm( nodes[0].ix, nodes[0].iy ), last = mm( nodes.back().ix, nodes.back().iy );
        std::vector<AnchorP>     es = c->ends ? std::vector<AnchorP>{ c->ends->first, c->ends->second } : std::vector<AnchorP>{ c->a, c->b };

        for( const AnchorP& e : es )
        {
            // a stub that starts from this very end (the web compares the point arrays by identity)
            const bool stub = std::any_of( c->stubs.begin(), c->stubs.end(), [&]( const Stub& sb ) { return sb.from && sb.from == e->pid; } );

            if( stub || jsHypot( first[0] - e->p[0], first[1] - e->p[1] ) < 1e-3 || jsHypot( last[0] - e->p[0], last[1] - e->p[1] ) < 1e-3 )
                join( me, grpOf( *e ) );
        }

        if( c->landed >= 0 && c->landed < (int) conns.size() )
        {
            auto it = st.node.find( conns[c->landed].get() );

            if( it != st.node.end() )
                join( me, it->second );
        }

        std::vector<Node> cells;
        cellsOf( *c, cells, owner );
        cells.insert( cells.end(), nodes.begin(), nodes.end() );

        for( const Node& n : cells )
        {
            if( const int id = at( n.l, n.ix, n.iy ) )
            {
                join( me, ng + id );
                touched( id, -1 - c->id );
            }
        }

        for( int gi : c->viaCells )
        {
            for( size_t l = 0; l < label.size(); l++ )
            {
                if( const int id = at( (int) l, gi % GW, gi / GW ) )
                {
                    join( me, ng + id );
                    touched( id, -1 - c->id );
                }
            }
        }
    }

    // the pads KiCad's DRC would call starved: fewer spokes into fill that joins something than the minimum.  Spokes
    // into an isolated island count only when nothing else does, and any track that leaves the pad (on any layer) with
    // its far end over this layer's fill counts as a spoke first, so a pad whose spokes reach only such an island is
    // starved as soon as it has a track: it gets one along a spoke, which joins the island to more than the pad.
    for( const Thermal& t : thermal )
    {
        auto lone = [&]( int id ) { auto it = touch.find( id ); return it == touch.end() || it->second.size() <= 1; };
        int  S = 0, I = 0;

        for( const auto& q : t.tips )
        {
            if( q[2] )
                ( lone( q[2] ) ? I : S )++;
        }

        if( ( S > 0 && S < s.minResolvedSpokes ) || ( S == 0 && I > 0 ) )
        {
            Starved sv{ t.a, t.l, S, s.minResolvedSpokes, {} };

            for( size_t i = 0; i < t.tips.size(); i++ )
            {
                if( t.tips[i][2] )
                    sv.tips.push_back( { t.tips[i][0], t.tips[i][1], t.d[i], lone( t.tips[i][2] ), t.tips[i][2] } );
            }

            st.starved.push_back( std::move( sv ) );
        }
    }

    JsMap<int, int>         count;
    std::unordered_set<int> hasPiece;

    for( int i = 1; i <= pieces; i++ )
        hasPiece.insert( find( ng + i ) );

    for( const AnchorP& a : anchors )
        count.at( find( grpOf( *a ) ) )++;

    int main = -1;

    for( auto& [r, n] : count )
    {
        if( hasPiece.count( r ) && ( main < 0 || n > count.value( main, 0 ) ) )
            main = r;
    }

    if( main < 0 )
        return std::nullopt;

    st.main = main;

    for( size_t l = 0; l < label.size(); l++ )
    {
        const std::vector<int>& lab = label[l];

        if( lab.empty() )
            continue;

        for( int i = 0; i < WH; i++ )
        {
            if( lab[i] && find( ng + lab[i] ) == main )
                st.cells.push_back( { i % GW, i / GW, (int) l } );
        }
    }

    return st;
}

/// Tracks cut a pour into pieces.  Whatever the pour was counted on to join but that ends up in a cut-off piece is
/// joined to the main body with a track of its own; a route that ended in a cut-off piece is taken out again.
void Router::stitch( const std::function<bool()>& timeUp )
{
    if( !opts.stitch )
        return;

    for( size_t ni = 0; ni < nets.size(); ni++ )
    {
        const NetInfoP net = nets[ni];

        if( !net->pour || !net->hasAnchors )
            continue;

        for( int round = 0; round < 4 && !timeUp(); round++ )
        {
            std::optional<PourState> st = pourState( *net );

            if( !st )
                break;

            bool dead = false;

            for( size_t i = 0; i < net->conns.size(); i++ )
            {
                const ConnP c = net->conns[i];

                if( c->nodes && c->zoneEnd && st->connRoot( c.get() ) != st->main )
                {
                    rip( c );
                    dead = true;
                    stat.deadEnds++;
                }
            }

            if( dead )
            {
                st = pourState( *net );

                if( !st )
                    break;
            }

            // the islands as they really are
            JsMap<int, int> idx;

            auto of = [&]( const Anchor& a )
            {
                const int r = st->root( grpOf( a ) );

                if( const int* i = idx.get( r ) )
                    return *i;

                const int i = (int) idx.size();
                idx.set( r, i );
                return i;
            };

            for( const AnchorP& a : net->anchors )
            {
                if( st->root( grpOf( *a ) ) == st->main )
                {
                    of( *a );
                    break;
                }
            }

            for( const AnchorP& a : net->anchors )
                a->cluster = of( *a );

            net->clusters = (int) idx.size();
            net->zoneCluster = 0;
            net->zoneCells = st->cells;

            for( const ConnP& c : net->conns )
            {
                if( c->nodes && c->a->cluster != c->b->cluster )   // it joined something other than the pad it set out for
                {
                    if( !c->ends )
                        c->ends = std::make_pair( c->a, c->b );

                    const int r = st->connRoot( c.get() );

                    if( st->root( grpOf( *c->a ) ) == r )
                        c->b = c->a;
                    else
                        c->a = c->b;
                }
            }

            if( idx.size() < 2 )
                break;

            bool gained = false;

            for( int k = 1; k < (int) idx.size() && !timeUp(); k++ )
            {
                const std::vector<int> comp = components( *net );

                if( comp[k] == comp[0] )
                    continue;

                ConnP c;

                for( const ConnP& x : net->conns )
                {
                    if( !x->nodes && ( ( x->a->cluster == k ) != ( x->b->cluster == k ) ) )
                    {
                        c = x;
                        break;
                    }
                }

                if( !c )
                {
                    bool    have = false;
                    double  bestD = 0;
                    AnchorP ba, bb;

                    for( const AnchorP& a : net->anchors )
                    {
                        if( a->cluster != k )
                            continue;

                        for( const AnchorP& b : net->anchors )
                        {
                            if( comp[b->cluster] != comp[0] )
                                continue;

                            const double d = jsHypot( a->p[0] - b->p[0], a->p[1] - b->p[1] );

                            if( !have || d < bestD )
                            {
                                have = true;
                                bestD = d;
                                ba = a;
                                bb = b;
                            }
                        }
                    }

                    if( !have )
                        continue;

                    c = std::make_shared<Conn>();
                    c->id = (int) conns.size();
                    c->net = net->key;
                    c->cls = classFor( net->key, std::min( roomAt( *ba, net->key ), roomAt( *bb, net->key ) ) );
                    c->a = ba;
                    c->b = bb;
                    c->len = bestD;
                    c->stitch = true;
                    conns.push_back( c );
                    net->conns.push_back( c );
                }

                c->why.reset();

                if( const std::optional<Found> found = find( c, false ) )
                {
                    commit( c, *found );
                    gained = true;
                    stat.stitched++;
                }
                else
                {
                    stat.stitchFailed++;
                }
            }

            // a connection that was never laid but whose ends are joined after all (through the pour, or another track)
            // is settled
            const std::vector<int> comp = components( *net );

            for( const ConnP& c : net->conns )
                c->moot = !c->nodes && comp[c->a->cluster] == comp[c->b->cluster];

            if( !gained )
                break;
        }

        feedThermals( *net );

        // A drop into the pour that no longer joins anything (its pad has since been tied to the main body another way,
        // or it ended in a piece nothing else is in) is a stub: take out each one the net stays whole without.
        auto loose = [&]() -> double
        {
            const std::optional<PourState> st = pourState( *net );

            if( !st )
                return INF;

            double n = 0;

            for( const AnchorP& a : net->anchors )
            {
                if( st->root( grpOf( *a ) ) != st->main )
                    n++;
            }

            return n;
        };

        double base = -1;

        for( size_t i = 0; i < net->conns.size(); i++ )
        {
            const ConnP c = net->conns[i];

            if( timeUp() )
                break;

            if( !c->nodes || !c->zoneEnd || c->spoke || std::any_of( conns.begin(), conns.end(), [&]( const ConnP& o ) { return o->nodes && o->landed == c->id; } ) )
                continue;

            if( base < 0 )
                base = loose();

            const Old old = save( *c );
            rip( c );

            if( loose() > base )
            {
                restore( *c, old, false );
                place( *c, 1 );
            }
            else
            {
                c->moot = true;
                stat.stubsRemoved++;
            }
        }
    }
}

/// Supply tracks are routed at the class width, so they never cost a connection, and then fattened piece by piece
/// wherever the exact clearances leave the room: wide along the run, necked down at tight pads.
/// route.ts crossesOwn: would a straight track p-q on layer l cross one of the net's own tracks anywhere but at p
/// (KiCad's DRC flags a track crossing another of its own net: track_self_crossing)?
bool Router::crossesOwn( const NetInfo& net, int l, const Pt& p, const Pt& q )
{
    auto cr = []( const Pt& o, const Pt& a, const Pt& b ) { return ( a[0] - o[0] ) * ( b[1] - o[1] ) - ( a[1] - o[1] ) * ( b[0] - o[0] ); };
    auto at = []( const Pt& u, const Pt& v ) { return jsHypot( u[0] - v[0], u[1] - v[1] ) < 1e-6; };
    const double eps = 1e-9;

    for( const ConnP& c : net.conns )
    {
        if( !c->nodes )
            continue;

        for( const ObstacleP& o : c->shapes )
        {
            const Shape& sh = *o->shape;

            if( sh.t != Shape::SEG || o->layers[0] != l )
                continue;

            const Pt     a = sh.a, b = sh.b;
            const double d1 = cr( a, b, p ), d2 = cr( a, b, q ), d3 = cr( p, q, a ), d4 = cr( p, q, b );

            if( std::abs( d1 ) < eps && std::abs( d2 ) < eps )   // on one line: any shared stretch past p is a crossing
            {
                double L = jsHypot( q[0] - p[0], q[1] - p[1] );

                if( !L )
                    L = 1;

                const double ux = ( q[0] - p[0] ) / L, uy = ( q[1] - p[1] ) / L;
                const double ta = ( a[0] - p[0] ) * ux + ( a[1] - p[1] ) * uy, tb = ( b[0] - p[0] ) * ux + ( b[1] - p[1] ) * uy;

                if( std::max( ta, tb ) > 1e-6 && std::min( ta, tb ) < L - 1e-6 )
                    return true;

                continue;
            }

            if( ( ( d1 > eps && d2 < -eps ) || ( d1 < -eps && d2 > eps ) ) && ( ( d3 > eps && d4 < -eps ) || ( d3 < -eps && d4 > eps ) ) )
                return true;

            if( std::abs( d2 ) < eps && std::min( a[0], b[0] ) - 1e-9 <= q[0] && q[0] <= std::max( a[0], b[0] ) + 1e-9
                && std::min( a[1], b[1] ) - 1e-9 <= q[1] && q[1] <= std::max( a[1], b[1] ) + 1e-9 && !at( q, a ) && !at( q, b ) )
                return true;   // ends on its side

            if( ( std::abs( d3 ) < eps && !at( a, p ) ) || ( std::abs( d4 ) < eps && !at( b, p ) ) )
            {
                const Pt     w = std::abs( d3 ) < eps ? a : b;
                const double L2 = ( q[0] - p[0] ) * ( q[0] - p[0] ) + ( q[1] - p[1] ) * ( q[1] - p[1] );
                const double t = ( ( w[0] - p[0] ) * ( q[0] - p[0] ) + ( w[1] - p[1] ) * ( q[1] - p[1] ) ) / ( L2 ? L2 : 1 );

                if( t > 1e-6 && t < 1 - 1e-6 )
                    return true;
            }
        }
    }

    return false;
}


/// route.ts feedThermals: a thermal pad whose spokes reach too little live fill on a layer (tracks fenced the fill round
/// it into an island, or took most of its spokes' room) gets short tracks out along its spokes into the fill: KiCad's
/// DRC counts each as a spoke (DRC_TEST_PROVIDER_ZONE_CONNECTIONS), and one into an island joins the island to more
/// than the pad.
void Router::feedThermals( NetInfo& net )
{
    const std::optional<PourState> st = pourState( net, true );

    if( !st || st->starved.empty() )
        return;

    const Pour& pour = *net.pour;

    for( const Starved& sv : st->starved )
    {
        const AnchorP&     a = sv.a;
        const PadThermal&  pd = *a->pad;
        int                S = sv.S;
        std::set<int>      opened;
        RuleClassP         cls;

        for( const ConnP& c : net.conns )
        {
            if( c->nodes )
            {
                cls = c->cls;
                break;
            }
        }

        if( !cls )
            cls = !net.conns.empty() ? net.conns[0]->cls : classFor( net.key, INF );

        const double bw = pd.bw >= 0 ? pd.bw : pour.bw, w = std::max( cls->width, bw );
        std::vector<const StarvedTip*> order;

        for( const StarvedTip& t : sv.tips )
            if( !t.lone )
                order.push_back( &t );

        for( const StarvedTip& t : sv.tips )
            if( t.lone )
                order.push_back( &t );

        for( const StarvedTip* t : order )
        {
            if( S >= sv.need )
                break;

            const Pt    e = { r6( a->p[0] + t->d[0] ), r6( a->p[1] + t->d[1] ) };
            const Shape sh = Shape::Seg( { a->p[0], a->p[1] }, e, w / 2 );

            if( !clearOf( sh, sv.l, net.key, cls->clr ) || crossesOwn( net, sv.l, a->p, e ) )
                continue;

            const int cx = (int) jsRound( ( a->p[0] - G.ox ) / G.g ), cy = (int) jsRound( ( a->p[1] - G.oy ) / G.g );
            ConnP     c = std::make_shared<Conn>();
            c->id = (int) conns.size();
            c->net = net.key;
            c->cls = cls;
            c->a = a;
            c->b = a;
            c->len = 0;
            c->nodes = std::make_shared<std::vector<Node>>( std::vector<Node>{ { cx, cy, sv.l }, { t->ix, t->iy, sv.l } } );
            auto o = std::make_shared<Obstacle>();
            o->net = net.key;
            o->layers = { sv.l };
            o->shape = mk( sh );
            o->clr = cls->clr;
            c->shapes.push_back( o );
            c->zoneEnd = true;
            c->stitch = true;
            c->spoke = true;
            conns.push_back( c );
            net.conns.push_back( c );
            place( *c, 1 );
            stat.thermalTracks++;
            S++;

            if( t->lone && !opened.count( t->id ) )   // the island now joins the track too
            {
                opened.insert( t->id );

                for( const StarvedTip& q : sv.tips )
                    if( q.id == t->id )
                        S++;
            }
        }
    }
}


/// The last step of a run: every connection back to the width its net asks for, wherever the copper beside it
/// leaves the room.  A connection that ends on a fine-pitch pad was searched at the width that fits between the
/// pad's neighbours (classFor's cap), and a supply in a net class of its own was never widened again (powerWidth
/// leaves those alone), so a USB-C connector's VBUS ran at 0.1 mm all the way to its fuse.  The neck now stays at
/// the pad: a long segment that cannot take the width whole is cut, and each piece that has the room takes it.
void Router::widen()
{
    for( const ConnP& c : conns )
    {
        if( !c->nodes )
            continue;

        double want = powerWidth( c->net );

        if( !want )
            want = signalWidth( *c );

        // the net's own width (its class, plan or impedance, and what its current needs): cut where a neck ends
        const double own = c->pair ? 0 : ownWidth( c->net );
        const bool   cut = own > c->cls->width + 1e-6 || powerWidth( c->net ) > 0;

        want = std::max( want, own );

        if( !( want > c->cls->width + 1e-6 ) )
            continue;

        place( *c, -1 );
        cur = c;
        curSoft = false;

        std::vector<ObstacleP> shapes;
        shapes.reserve( c->shapes.size() );

        for( const ObstacleP& o : c->shapes )
        {
            shapes.push_back( o );
            Shape& sh = const_cast<Shape&>( *o->shape );   // widened in place, as route.ts does

            if( sh.t != Shape::SEG || o->tuned )
                continue;

            const double r0 = sh.r;
            bool         done = !( want / 2 > r0 + 1e-6 );

            for( double w : { want, ( want + c->cls->width ) / 2 } )
            {
                if( done )
                    break;

                sh.r = w / 2;

                if( clearOf( sh, o->layers[0], c->net, c->cls->clr ) )
                    done = true;
                else
                    sh.r = r0;
            }

            const double len = jsHypot( sh.b[0] - sh.a[0], sh.b[1] - sh.a[1] );

            if( done || !cut || len < 1.0 )
                continue;

            // pieces of about half a millimetre, each as wide as its own surroundings allow
            const int           n = std::min( 96, (int) std::ceil( len / 0.5 ) );
            const Pt            a = sh.a, b = sh.b;
            std::vector<double> rr( n, r0 );
            bool                any = false;
            auto at = [&]( int i ) { return Pt{ a[0] + ( b[0] - a[0] ) * i / n, a[1] + ( b[1] - a[1] ) * i / n }; };

            for( int i = 0; i < n; i++ )
            {
                for( double w : { want, ( want + c->cls->width ) / 2 } )
                {
                    if( !( w / 2 > r0 + 1e-6 ) )
                        continue;

                    if( clearOf( Shape::Seg( at( i ), at( i + 1 ), w / 2 ), o->layers[0], c->net, c->cls->clr ) )
                    {
                        rr[i] = w / 2;
                        any = true;
                        break;
                    }
                }
            }

            if( !any )
                continue;

            // runs of equal width become one segment each; the first keeps this obstacle
            bool first = true;

            for( int i = 0; i < n; )
            {
                int k = i + 1;

                while( k < n && std::abs( rr[k] - rr[i] ) < 1e-9 )
                    k++;

                if( first )
                {
                    sh.a = at( i );
                    sh.b = k == n ? b : at( k );
                    sh.r = rr[i];
                    first = false;
                }
                else
                {
                    ObstacleP piece = std::make_shared<Obstacle>( *o );
                    piece->shape = mk( Shape::Seg( at( i ), k == n ? b : at( k ), rr[i] ) );
                    shapes.push_back( piece );
                }

                i = k;
            }

            stat.necksCut++;
        }

        c->shapes = shapes;
        place( *c, 1 );
    }
}

} // namespace AR
} // namespace ANALYSIS
