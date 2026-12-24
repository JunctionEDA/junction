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

// router/route.ts, lines 1058 to 1162: a pair that leaves its pads uncoupled and gathers a little way off.

#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

/// A pair that cannot run coupled right from its pads: the balls of a grid array or the vias of its fan-out stand a
/// whole pitch apart with other balls between and round them, and two tracks and their gap do not pass between two
/// balls.  As a person (and KiCad's pair router) does it, each line then leaves its pad as a single track, through
/// its own channel, to the nearest place where the two can stand side by side; from there on they are one coupled
/// run.  This finds that place for one end, on layer l, and the two single tracks to it; nothing when none is within
/// reach.
std::optional<EscEnd> Router::escapeEnd( Pair& pr, bool end, int l, const RuleClassP& wide, double w, double d, double clr )
{
    const ConnP& cp = pr.cp;
    const ConnP& cn = pr.cn;
    auto         at = []( const ConnP& c, bool isA ) -> AnchorP& { return isA ? c->a : c->b; };
    const bool   nEnd = pr.swap ? !end : end;
    const AnchorP A = at( cp, end ), B = at( cn, nEnd ), oa = at( cp, !end ), ob = at( cn, !nEnd );
    const Pt     mid{ ( A->p[0] + B->p[0] ) / 2, ( A->p[1] + B->p[1] ) / 2 }, T{ ( oa->p[0] + ob->p[0] ) / 2, ( oa->p[1] + ob->p[1] ) / 2 };
    double       ux = T[0] - mid[0], uy = T[1] - mid[1];
    const double hu = jsHypot( ux, uy );

    if( hu < 1e-6 )
        return std::nullopt;

    ux /= hu;
    uy /= hu;
    const double         maxLen = opts.maxUncoupled && *opts.maxUncoupled ? *opts.maxUncoupled : 10;
    std::vector<uint8_t> rt( G.routable.size(), 0 );
    rt[l] = 1;

    auto cellOf = [&]( const Pt& q ) { return std::array<int, 2>{ (int) jsRound( ( q[0] - G.ox ) / G.g ), (int) jsRound( ( q[1] - G.oy ) / G.g ) }; };
    auto inside = [&]( const std::array<int, 2>& k ) { return k[0] >= 0 && k[1] >= 0 && k[0] < G.W && k[1] < G.H; };

    auto freeWide = [&]( const Pt& q )
    {
        const std::array<int, 2> k = cellOf( q );
        return inside( k ) && !wide->full[l][k[1] * G.W + k[0]];
    };

    auto point = [&]( const Pt& q )
    {
        AnchorP a = std::make_shared<Anchor>();
        a->p = q; a->layers = { l }; a->shape = mk( Shape::Circle( q[0], q[1], w / 2 ) ); a->cluster = 0;
        return a;
    };

    auto lenOf = []( const std::vector<Pt>& t )
    {
        double sum = 0;

        for( size_t i = 0; i + 1 < t.size(); i++ )
            sum += jsHypot( t[i + 1][0] - t[i][0], t[i + 1][1] - t[i][1] );

        return sum;
    };

    // one line from its pad to its point: a search of its own on this layer, every piece then checked exactly
    auto legInner = [&]( const ConnP& conn, const NetInfoP& net, const AnchorP& from, const Pt& to ) -> std::optional<std::vector<Pt>>
    {
        Anchor target;
        target.p = to; target.layers = { l }; target.shape = mk( Shape::Circle( to[0], to[1], G.g * 1.5 ) ); target.cluster = 0;
        const std::optional<Terminal> src = access( *from, conn->cls->full, &rt ), tgt = access( target, conn->cls->full, &rt );

        if( !src || !tgt )
            return std::nullopt;

        const int  pad = (int) std::ceil( 3 / G.g );
        ProbeInput in;
        in.G = &G; in.maps = &conn->cls->full; in.vmaps = &conn->cls->vfull; in.src = *src; in.tgt = tgt;
        in.win = { std::max( 0, std::min( src->ix, tgt->ix ) - pad ), std::max( 0, std::min( src->iy, tgt->iy ) - pad ),
                   std::min( G.W - 1, std::max( src->ix, tgt->ix ) + pad ), std::min( G.H - 1, std::max( src->iy, tgt->iy ) + pad ) };
        in.pref = pref; in.W = W; in.allowVias = false; in.maxSteps = 4e5; in.routable = &rt;
        const std::optional<ProbeResult> res = probe( in );

        if( !res )
            return std::nullopt;

        std::vector<Pt> pts;

        for( const Node& n : mitre( simplify( res->nodes ), conn->cls->full ) )
            pts.push_back( mm( n.ix, n.iy ) );

        if( pts.empty() )
            return std::nullopt;

        if( jsHypot( pts[0][0] - from->p[0], pts[0][1] - from->p[1] ) > jsHypot( pts.back()[0] - from->p[0], pts.back()[1] - from->p[1] ) )
            std::reverse( pts.begin(), pts.end() );

        std::vector<Pt> all{ from->p }, out;

        if( src->esc )
            all.push_back( *src->esc );

        all.insert( all.end(), pts.begin(), pts.end() );
        all.push_back( to );

        for( const Pt& q : all )
        {
            if( out.empty() || jsHypot( q[0] - out.back()[0], q[1] - out.back()[1] ) > 1e-4 )
                out.push_back( q );
        }

        // the search ends on the grid point nearest the place asked for: no jog back from it
        if( out.size() > 2 && jsHypot( out[out.size() - 2][0] - to[0], out[out.size() - 2][1] - to[1] ) < G.g * 2.2 )
            out.erase( out.end() - 2 );

        if( out.size() < 2 || lenOf( out ) > maxLen )
            return std::nullopt;

        for( size_t i = 0; i + 1 < out.size(); i++ )
        {
            if( !clearOf( Shape::Seg( out[i], out[i + 1], w / 2 ), l, net->key, conn->cls->clr ) )
                return std::nullopt;
        }

        return out;
    };

    auto leg = [&]( const ConnP& conn, const NetInfoP& net, const AnchorP& from, const Pt& to )
    {
        lift( *net, 1, conn->cls );
        cur = conn;
        curSoft = false;
        std::optional<std::vector<Pt>> r = legInner( conn, net, from, to );
        lift( *net, -1, conn->cls );
        return r;
    };

    auto rot = [&]( double a ) -> Pt
    {
        const double c = jsCos( a ), sn = jsSin( a );
        return { ux * c - uy * sn, ux * sn + uy * c };
    };

    int                   tries = 0, found = 0;
    std::optional<EscEnd> best;

    // towards the other end first, however far the first free place is; then to the sides; never behind the pads
    // (the pair would have to come back over its own escape)
    static const std::vector<std::vector<double>> FANS{ { 0, 22.5, -22.5, 45, -45 }, { 67.5, -67.5, 90, -90 } };

    for( const std::vector<double>& fan : FANS )
    {
        for( double dist : { 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 5.0, 6.0, 8.0 } )
        {
            for( double ang : fan )
            {
                if( dist > maxLen )
                    break;

                const Pt                 r = rot( ang * M_PI / 180 );
                const std::array<int, 2> mc = cellOf( { mid[0] + r[0] * dist, mid[1] + r[1] * dist } );
                const Pt                 M = mm( mc[0], mc[1] );
                // the pair goes on from M towards the other end, along the nearest of the eight directions
                const double o = jsRound( jsAtan2( T[1] - M[1], T[0] - M[0] ) / ( M_PI / 4 ) ) * ( M_PI / 4 );
                const Pt     e{ jsCos( o ), jsSin( o ) }, n{ -e[1], e[0] };

                if( !freeWide( M ) || !freeWide( { M[0] + e[0] * 0.8, M[1] + e[1] * 0.8 } ) || !freeWide( { M[0] + e[0] * 1.6, M[1] + e[1] * 1.6 } ) )
                    continue;

                const double        side = ( A->p[0] - B->p[0] ) * n[0] + ( A->p[1] - B->p[1] ) * n[1];
                std::vector<double> sgs = std::fabs( side ) < 1e-6 ? std::vector<double>{ 1, -1 } : std::vector<double>{ jsSign( side ) };

                for( double sg : sgs )
                {
                    const Pt Lp{ r6( M[0] + n[0] * d * sg ), r6( M[1] + n[1] * d * sg ) }, Ln{ r6( M[0] - n[0] * d * sg ), r6( M[1] - n[1] * d * sg ) };

                    if( ++tries > 60 )
                        return best;

                    // each line comes up to its point from behind, along the way the pair goes on: a straight piece
                    // `back` long (on an upright or level run both lengths are chosen so that the 45 degree piece
                    // starts on the search grid)
                    const bool   axis = std::fabs( e[0] ) < 1e-6 || std::fabs( e[1] ) < 1e-6;
                    const double sp = axis ? std::ceil( ( d + 2 * G.g ) / G.g - 1e-6 ) * G.g - d : 3 * G.g;
                    const double back = axis ? std::ceil( ( 2 * ( w + clr ) + sp ) / G.g - 1e-6 ) * G.g - sp : 2 * ( w + clr );
                    const Pt     Bp{ r6( Lp[0] - e[0] * back ), r6( Lp[1] - e[1] * back ) }, Bn{ r6( Ln[0] - e[0] * back ), r6( Ln[1] - e[1] * back ) };
                    // ... and reaches that piece on a 45 degree piece from the outside, so the two lines close in like a funnel
                    const Pt Op{ r6( Bp[0] + ( n[0] * sg - e[0] ) * sp ), r6( Bp[1] + ( n[1] * sg - e[1] ) * sp ) },
                             On{ r6( Bn[0] - ( n[0] * sg + e[0] ) * sp ), r6( Bn[1] - ( n[1] * sg + e[1] ) * sp ) };

                    auto tail = [&]( const ConnP& conn, const NetInfoP& net, const std::optional<std::vector<Pt>>& t, const Pt& via,
                                     const Pt& to ) -> std::optional<std::vector<Pt>>
                    {
                        if( !t )
                            return std::nullopt;

                        const Pt from = t->back();
                        lift( *net, 1, conn->cls );
                        cur = conn;
                        curSoft = false;
                        const bool ok = clearOf( Shape::Seg( from, via, w / 2 ), l, net->key, conn->cls->clr )
                                        && clearOf( Shape::Seg( via, to, w / 2 ), l, net->key, conn->cls->clr );
                        lift( *net, -1, conn->cls );

                        if( !ok )
                            return std::nullopt;

                        std::vector<Pt> out = *t;
                        out.push_back( via );
                        out.push_back( to );
                        return out;
                    };

                    const std::optional<std::vector<Pt>> lp0 = leg( cp, pr.p, A, Op );
                    const std::optional<std::vector<Pt>> legP = tail( cp, pr.p, lp0, Bp, Lp );

                    if( !legP )
                        continue;

                    // the second line keeps clear of the first
                    std::vector<Obstacle> stamps;

                    for( size_t i = 0; i + 1 < legP->size(); i++ )
                    {
                        Obstacle ob2;
                        ob2.net = pr.p->key; ob2.layers = { l }; ob2.shape = mk( Shape::Seg( ( *legP )[i], ( *legP )[i + 1], w / 2 ) ); ob2.clr = clr;
                        stamps.push_back( ob2 );
                    }

                    // (on the grid only up to its last straight piece: the other line ends right beside that one)
                    const std::vector<Obstacle> grid = jsSlice( stamps, 0, -2 );

                    for( const Obstacle& ob2 : grid )
                        stampClass( G, *cn->cls, ob2, 1, false );

                    const std::optional<std::vector<Pt>> ln0 = leg( cn, pr.n, B, On );
                    const std::optional<std::vector<Pt>> legN = tail( cn, pr.n, ln0, Bn, Ln );

                    for( const Obstacle& ob2 : grid )
                        stampClass( G, *cn->cls, ob2, -1, false );

                    if( !legN )
                        continue;

                    bool close = false;

                    for( const Obstacle& x : stamps )
                    {
                        for( size_t i = 0; i + 1 < legN->size() && !close; i++ )
                        {
                            if( shapeGap( *x.shape, Shape::Seg( ( *legN )[i], ( *legN )[i + 1], w / 2 ) ) < clr - 1e-4 )
                                close = true;
                        }

                        if( close )
                            break;
                    }

                    if( close )
                        continue;

                    // the first one that is about as short as it can be; else the shortest of the first few
                    EscEnd got;
                    got.P = point( Lp ); got.N = point( Ln ); got.legP = *legP; got.legN = *legN; got.len = std::max( lenOf( *legP ), lenOf( *legN ) );

                    if( !best || got.len < best->len )
                        best = got;

                    if( got.len <= dist * 1.5 + 1 || ++found >= 6 )
                        return best;
                }
            }
        }
    }

    return best;
}

std::string Router::layPair( Pair& pr )
{
    const std::string why = layPairOnce( pr );

    if( why.empty() || !opts.pairEscape || Rx( why, "too close together", false ) )
        return why;

    const ConnP& cp = pr.cp;
    const ConnP& cn = pr.cn;
    const double w = std::min( cp->cls->width, cn->cls->width ), clr = std::max( cp->cls->clr, cn->cls->clr );
    const double gap = std::max( { clr, opts.pairGap ? *opts.pairGap : 0.0, zGap.value( pr.p->key, 0 ) } ), d = ( w + gap ) / 2;
    const std::string key = "pair/" + num( w ) + "/" + num( gap ) + "/" + num( clr ) + ( !cp->cls->open ? "/q" : "" );
    RuleClassP*       widep = G.classes.get( key );

    if( !widep )
        return why;

    const RuleClassP wide = *widep;

    // Each end may leave from its pad or from the net's own copper beside it: a ball inside a BGA has only the top
    // layer, which the neighbours' dog-bones fill, while its fan-out via (same island, a ball pitch away) reaches the
    // inner layers where there is room (the Artix-7 board's strobe pairs).  Per layer, each end takes its pad when the
    // pad is on that layer, else the nearest via of its island that is.
    auto near_ = []( const NetInfoP& net, const AnchorP& a )
    {
        std::vector<AnchorP> rest;

        for( const AnchorP& x : net->anchors )
        {
            if( x != a && x->grp && a->grp && *x->grp == *a->grp && x->layers.size() > a->layers.size()
                && jsHypot( x->p[0] - a->p[0], x->p[1] - a->p[1] ) <= 3 )
                rest.push_back( x );
        }

        jsSort( rest.begin(), rest.end(), [&]( const AnchorP& x, const AnchorP& y )
                          {
                              return jsHypot( x->p[0] - a->p[0], x->p[1] - a->p[1] ) < jsHypot( y->p[0] - a->p[0], y->p[1] - a->p[1] );
                          } );
        std::vector<AnchorP> out{ a };
        out.insert( out.end(), rest.begin(), rest.end() );
        return out;
    };

    struct END
    {
        ConnP                c;
        bool                 isA;
        std::vector<AnchorP> alt;
    };

    auto at = []( const ConnP& c, bool isA ) -> AnchorP& { return isA ? c->a : c->b; };
    const bool nA = !pr.swap, nB = pr.swap;
    std::vector<END> ends{ { cp, true, near_( pr.p, cp->a ) }, { cp, false, near_( pr.p, cp->b ) }, { cn, nA, near_( pr.n, at( cn, nA ) ) },
                           { cn, nB, near_( pr.n, at( cn, nB ) ) } };
    std::vector<AnchorP> keep;

    for( const END& e : ends )
        keep.push_back( at( e.c, e.isA ) );

    std::vector<int> layers;

    for( size_t l = 0; l < G.layers.size(); l++ )
    {
        if( !G.routable[l] )
            continue;

        bool every = true;

        for( const END& e : ends )
        {
            if( !std::any_of( e.alt.begin(), e.alt.end(), [&]( const AnchorP& x ) { return has( x->layers, (int) l ); } ) )
                every = false;
        }

        if( every )
            layers.push_back( (int) l );
    }

    if( layers.empty() )
        return why;

    // the pads' own layers first (no via in the way), then the layers only the vias reach
    auto offPad = [&]( int x )
    {
        for( const END& e : ends )
        {
            if( !has( e.alt[0]->layers, x ) )
                return 1;
        }

        return 0;
    };

    jsSort( layers.begin(), layers.end(), [&]( int x, int y ) { return offPad( x ) < offPad( y ); } );

    auto restore = [&]()
    {
        for( size_t i = 0; i < ends.size(); i++ )
            at( ends[i].c, ends[i].isA ) = keep[i];
    };

    for( int l : layers )
    {
        for( const END& e : ends )
            at( e.c, e.isA ) = *std::find_if( e.alt.begin(), e.alt.end(), [&]( const AnchorP& x ) { return has( x->layers, l ); } );

        lift( *pr.n, 1, wide );
        lift( *pr.p, 1, wide );
        std::optional<EscEnd> a = escapeEnd( pr, true, l, wide, w, d, clr ), b;

        if( a )
            b = escapeEnd( pr, false, l, wide, w, d, clr );

        lift( *pr.p, -1, wide );
        lift( *pr.n, -1, wide );

        if( !a || !b )
        {
            restore();
            continue;
        }

        pr.esc = PairEsc{ l, *a, *b };
        const std::string w2 = layPairOnce( pr );

        if( w2.empty() )
        {
            restore();
            return "";
        }

        pr.esc.reset();
        pr.laid.reset();
        restore();
    }

    return why;
}

} // namespace AR
} // namespace ANALYSIS
