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

// router/route.ts, lines 1163 to 1272: one coupled run of a pair, and the serpentine shapes of length matching.

#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

struct GATHER
{
    AnchorP g;
    Pt      e{}, q{};
    double  s = 0;
};

struct LAID
{
    int               l = 0;
    std::vector<Node> nodes;
    Features          feat;
    std::vector<Pt>   tp, tn;
};

} // namespace

std::string Router::layPairOnce( Pair& pr )
{
    const ConnP& cp = pr.cp;
    const ConnP& cn = pr.cn;
    const double w = std::min( cp->cls->width, cn->cls->width ), clr = std::max( cp->cls->clr, cn->cls->clr );
    const double gap = std::max( { clr, opts.pairGap ? *opts.pairGap : 0.0, zGap.value( pr.p->key, 0 ) } ), d = ( w + gap ) / 2;
    const PairEnds   E4 = pairEnds( pr );
    const AnchorP    Pa = E4.Pa, Pb = E4.Pb, Na = E4.Na, Nb = E4.Nb;
    std::vector<int> layers;

    for( size_t l = 0; l < G.layers.size(); l++ )
    {
        if( G.routable[l] && has( Pa->layers, (int) l ) && has( Pb->layers, (int) l ) && has( Na->layers, (int) l ) && has( Nb->layers, (int) l ) )
            layers.push_back( (int) l );
    }

    if( layers.empty() )
        return layPairVias( pr );

    const std::string key = "pair/" + num( w ) + "/" + num( gap ) + "/" + num( clr ) + ( !cp->cls->open ? "/q" : "" );
    RuleClassP        wide;

    if( RuleClassP* have = G.classes.get( key ) )
    {
        wide = *have;
    }
    else
    {
        wide = buildClass( G, key, 2 * w + gap, clr, cp->cls->viaD, cp->cls->viaDrill, cp->cls->kind, cp->cls->open, cp->cls->feed );

        for( const ConnP& o : conns )
        {
            if( o->nodes )
            {
                for( const ObstacleP& sh : o->shapes )
                    stampClass( G, *wide, *sh, 1, false );
            }
        }
    }

    auto half = []( const Anchor& a ) -> double
    {
        if( !a.shape )
            return 0;

        const Shape& sh = *a.shape;

        if( sh.t == Shape::CIRCLE )
            return sh.r;

        const double v = std::max( sh.w, sh.h ) / 2;
        return v ? v : sh.r;
    };

    // Each end gathers the pair a little way off its pads, square to the line between them, on either side of it.
    auto gather = [&]( const Anchor& a, const Anchor& b, const Anchor& toward )
    {
        const double mx = ( a.p[0] + b.p[0] ) / 2, my = ( a.p[1] + b.p[1] ) / 2;
        double       ex = -( a.p[1] - b.p[1] ), ey = a.p[0] - b.p[0];
        const double h = jsHypot( ex, ey );
        ex /= h;
        ey /= h;
        // each track runs straight off its pad to just past the pad's end, turns in at 45 degrees until the two are
        // side by side (q), and from there they go on together to the gathering point
        const double s1 = std::max( half( a ), half( b ) ) + clr * 0.7, jog = std::max( 0.0, h / 2 - d );
        // straight out first; then a little to either side, where something stands right in front of the pads
        std::vector<GATHER> out;
        const double        fwd = ( toward.p[0] - mx ) * ex + ( toward.p[1] - my ) * ey >= 0 ? 1 : -1;   // first the side that faces the other end

        for( double sh : { 0.0, 0.4, -0.4, 0.8, -0.8 } )
        {
            for( double sg : { fwd, -fwd } )
            {
                const double tq = s1 + jog + std::fabs( sh ) + 0.05, t = tq + 2 * d + 0.1 + G.g;
                const double ox = mx - ey * sh, oy = my + ex * sh;
                const Pt     p{ r6( ox + ex * t * sg ), r6( oy + ey * t * sg ) };
                GATHER       g;
                g.g = std::make_shared<Anchor>();
                g.g->p = p; g.g->layers = layers; g.g->shape = mk( Shape::Circle( p[0], p[1], G.g * 1.5 ) ); g.g->cluster = 0;
                g.e = { ex * sg, ey * sg };
                g.q = { r6( ox + ex * tq * sg ), r6( oy + ey * tq * sg ) };
                g.s = s1;
                out.push_back( g );
            }
        }

        return out;
    };

    std::string why = "there is no room for the two tracks side by side", close;
    lift( *pr.p, 1, wide );
    lift( *pr.n, 1, wide );
    std::optional<LAID> laid;

    // the pair leaves a gathering point away from its pads, never back over them
    auto wall = [&]( U16& mp, const GATHER& at, const Terminal& cell, int sign )
    {
        const double R = std::max( 1.5, jsHypot( Pa->p[0] - Na->p[0], Pa->p[1] - Na->p[1] ) );
        const int    n = (int) std::ceil( R / G.g ), cx = cell.ix, cy = cell.iy;   // behind the cell the pair really starts from

        for( int dy = -n; dy <= n; dy++ )
        {
            for( int dx = -n; dx <= n; dx++ )
            {
                const int ix = cx + dx, iy = cy + dy;

                if( ix < 0 || iy < 0 || ix >= G.W || iy >= G.H )
                    continue;

                if( ( dx * at.e[0] + dy * at.e[1] ) * G.g < -G.g * 0.6 )
                    mp[iy * G.W + ix] += sign;
            }
        }
    };

    auto wideCur = [&]()
    {
        cur = std::make_shared<Conn>( *cp );
        cur->cls = wide;
        curSoft = false;
    };

    wideCur();

    // Two ends that face each other at close range (series resistors right behind a connector) need no search: the
    // pair goes straight across from where one end has gathered to where the other has.
    for( int l : layers )
    {
        if( laid )
            break;

        const GATHER ga = gather( *Pa, *Na, *Pb )[0], gb = gather( *Pb, *Nb, *Pa )[0];
        const double span = jsHypot( gb.q[0] - ga.q[0], gb.q[1] - ga.q[1] );

        if( span < 0.1 || span > 6 )
            continue;

        auto cell = [&]( const Pt& q ) { return Node{ (int) jsRound( ( q[0] - G.ox ) / G.g ), (int) jsRound( ( q[1] - G.oy ) / G.g ), l }; };
        const std::vector<Node> nodes{ cell( ga.q ), cell( gb.q ) };
        const std::vector<Lead> lead{ { ga.e, ga.s }, { gb.e, gb.s } };

        // a short piece straight on at each end, so the two tracks stand square to their pads where they meet them
        for( double L1 : { 0.4, 0.3, 0.2 } )
        {
            if( laid )
                break;

            const Pt     a1{ r6( ga.q[0] + ga.e[0] * L1 ), r6( ga.q[1] + ga.e[1] * L1 ) }, b1{ r6( gb.q[0] + gb.e[0] * L1 ), r6( gb.q[1] + gb.e[1] * L1 ) };
            const double along = ( b1[0] - a1[0] ) * ga.e[0] + ( b1[1] - a1[1] ) * ga.e[1],
                         across = std::fabs( ( b1[0] - a1[0] ) * ga.e[1] - ( b1[1] - a1[1] ) * ga.e[0] );

            // no sideways dog-leg for the sake of a millimetre of pair
            if( along < 0.02 || ( a1[0] - b1[0] ) * gb.e[0] + ( a1[1] - b1[1] ) * gb.e[1] < 0.02 || across > along * 1.2 + 0.02 )
            {
                close = "the two ends are too close together for a coupled run";
                continue;
            }

            const std::vector<Pt> c{ ga.q, a1, b1, gb.q };

            for( double sgn : { 1.0, -1.0 } )
            {
                const PairTracks r = pairTracks( pr, c, l, w, d, clr, sgn, lead );

                if( !r.why.empty() )
                {
                    why = r.why;
                    continue;
                }

                pr.laid = PairLaid{ c, l, w, d, clr, sgn, lead };
                laid = LAID{ l, nodes, featuresOf( G, nodes, pref ), r.tp, r.tn };
                break;
            }
        }
    }

    int  tries = 0;
    bool done = false;

    for( int l : layers )
    {
        if( done )
            break;

        for( const GATHER& ga : gather( *Pa, *Na, *Pb ) )
        {
            if( done )
                break;

            for( const GATHER& gb : gather( *Pb, *Nb, *Pa ) )
            {
                if( laid )
                {
                    done = true;
                    break;
                }

                wideCur();
                std::vector<uint8_t> rt( G.routable.size(), 0 );
                rt[l] = 1;
                const std::optional<Terminal> src = access( *ga.g, wide->full, &rt ), tgt = access( *gb.g, wide->full, &rt );

                if( !src || !tgt )
                    continue;

                wall( wide->full[l], ga, *src, 1 );
                wall( wide->full[l], gb, *tgt, 1 );
                std::optional<ProbeResult> res;

                if( !wide->full[l][src->iy * G.W + src->ix] && !wide->full[l][tgt->iy * G.W + tgt->ix] )
                {
                    ProbeInput in;
                    in.G = &G; in.maps = &wide->full; in.vmaps = &wide->vfull; in.src = *src; in.tgt = tgt;
                    in.win = { 0, 0, G.W - 1, G.H - 1 };
                    in.pref = pref; in.W = W; in.allowVias = false; in.maxSteps = 6e6; in.routable = &rt;
                    res = probe( in );
                }

                wall( wide->full[l], ga, *src, -1 );
                wall( wide->full[l], gb, *tgt, -1 );

                if( !res )
                    continue;

                if( ++tries > 12 )
                {
                    done = true;
                    break;
                }

                const std::vector<Node> nodes = mitre( simplify( res->nodes ), wide->full );
                std::vector<Pt>         c;

                for( const Node& n : nodes )
                {
                    const Pt q = mm( n.ix, n.iy );

                    if( c.empty() || jsHypot( q[0] - c.back()[0], q[1] - c.back()[1] ) > 1e-6 )
                        c.push_back( q );
                }

                if( c.size() < 2 )
                    continue;

                if( jsHypot( c[0][0] - ga.g->p[0], c[0][1] - ga.g->p[1] ) > jsHypot( c.back()[0] - ga.g->p[0], c.back()[1] - ga.g->p[1] ) )
                    std::reverse( c.begin(), c.end() );

                // the lead-in runs exactly along the pads' axis into the gathering cell, wherever the grid put that cell
                auto back = [&]( const Pt& p, const Pt& e ) -> Pt
                {
                    return { r6( p[0] - e[0] * ( 2 * d + 0.1 + G.g ) ), r6( p[1] - e[1] * ( 2 * d + 0.1 + G.g ) ) };
                };

                const Pt first = back( c[0], ga.e ), last = back( c.back(), gb.e );
                c.insert( c.begin(), first );
                c.push_back( last );

                for( double sgn : { 1.0, -1.0 } )   // which track is whose: the way round in which the two fans do not cross
                {
                    const std::vector<Lead> lead{ { ga.e, ga.s }, { gb.e, gb.s } };
                    const PairTracks        r = pairTracks( pr, c, l, w, d, clr, sgn, lead );

                    if( !r.why.empty() )
                    {
                        why = r.why;
                        continue;
                    }

                    pr.laid = PairLaid{ c, l, w, d, clr, sgn, lead };
                    laid = LAID{ l, nodes, res->feat, r.tp, r.tn };
                    done = true;
                    break;
                }

                if( done )
                    break;
            }
        }
    }

    lift( *pr.n, -1, wide );
    lift( *pr.p, -1, wide );

    if( !laid )
        return !close.empty() ? close : why;

    auto put = [&]( const ConnP& c, const std::vector<Pt>& t )
    {
        c->shapes.clear();

        for( size_t i = 0; i + 1 < t.size(); i++ )
        {
            if( jsHypot( t[i + 1][0] - t[i][0], t[i + 1][1] - t[i][1] ) > 1e-4 )
            {
                ObstacleP o = std::make_shared<Obstacle>();
                o->net = c->net; o->layers = { laid->l }; o->shape = mk( Shape::Seg( t[i], t[i + 1], pairWidth( pr, t, (int) i, w, clr ) / 2 ) );
                o->clr = c->cls->clr;
                c->shapes.push_back( o );
            }
        }

        c->nodes = std::make_shared<std::vector<Node>>( laid->nodes );
        c->viaCells.clear();
        c->stubs.clear();
        c->feat = laid->feat;
        c->landed = -1;
        c->zoneEnd = false;
        c->pair = true;
        c->rips = 99;
        c->why.reset();
        place( *c, 1 );
        double len = 0;

        for( size_t i = 0; i + 1 < t.size(); i++ )
            len += jsHypot( t[i + 1][0] - t[i][0], t[i + 1][1] - t[i][1] );

        return len;
    };

    const double lp = put( cp, laid->tp ), ln = put( cn, laid->tn );
    PairReport   rep;
    rep.p = pr.p->key; rep.n = pr.n->key; rep.coupled = true; rep.layer = G.layers[laid->l]; rep.width = w; rep.gap = jsFixed( gap, 4 );
    rep.lengthP = jsFixed( lp, 3 ); rep.lengthN = jsFixed( ln, 3 ); rep.skew = jsFixed( std::fabs( lp - ln ), 3 );

    if( pr.esc )
        rep.uncoupled = jsFixed( std::max( pr.esc->a.len, pr.esc->b.len ), 3 );

    pairReports.set( std::to_string( cp->id ) + "/" + std::to_string( cn->id ), rep );
    return "";
}

// ------------------------------------------------------------------ length matching

/// A run of n serpentine humps on the piece a to b, swinging A to one side: square humps S wide and S apart with
/// chamfered corners.  Each adds 2A - 2.343 ch to the length.
std::vector<Pt> Router::humps( const Pt& a, const Pt& b, int n, double A, double S, double ch, double side )
{
    const double L = jsHypot( b[0] - a[0], b[1] - a[1] ), ux = ( b[0] - a[0] ) / L, uy = ( b[1] - a[1] ) / L, nx = -uy * side, ny = ux * side;

    auto at = [&]( double x, double y ) -> Pt { return { r6( a[0] + ux * x + nx * y ), r6( a[1] + uy * x + ny * y ) }; };

    std::vector<Pt> out{ a };
    const double    s0 = ( L - ( 2 * n - 1 ) * S ) / 2;

    for( int k = 0; k < n; k++ )
    {
        const double x = s0 + 2 * k * S;

        for( const Pt& p : { at( x - ch, 0 ), at( x, ch ), at( x, A - ch ), at( x + ch, A ), at( x + S - ch, A ), at( x + S, A - ch ), at( x + S, ch ),
                             at( x + S + ch, 0 ) } )
            out.push_back( p );
    }

    out.push_back( b );
    return out;
}

/// For the last fraction of a millimetre: n shallow bumps with 45 degree flanks, each h high and r long on top.  Each
/// adds 0.828 h.
std::vector<Pt> Router::bumps( const Pt& a, const Pt& b, int n, double h, double r, double side )
{
    const double L = jsHypot( b[0] - a[0], b[1] - a[1] ), ux = ( b[0] - a[0] ) / L, uy = ( b[1] - a[1] ) / L, nx = -uy * side, ny = ux * side;

    auto at = [&]( double x, double y ) -> Pt { return { r6( a[0] + ux * x + nx * y ), r6( a[1] + uy * x + ny * y ) }; };

    std::vector<Pt> out{ a };
    const double    one = 2 * h + r, s0 = ( L - n * one - ( n - 1 ) * r ) / 2;

    for( int k = 0; k < n; k++ )
    {
        const double x = s0 + k * ( one + r );

        for( const Pt& p : { at( x, 0 ), at( x + h, h ), at( x + h + r, h ), at( x + one, 0 ) } )
            out.push_back( p );
    }

    out.push_back( b );
    return out;
}

/// The serpentines to try on a straight piece L long for `left` mm more: deep square humps first, then more and
/// shallower ones, and shallow bumps when what is missing is less than the smallest hump adds.
std::vector<Meander> Router::meanders( const Pt& a, const Pt& b, double L, double left, double tol, const MeanderGeom& g )
{
    std::vector<Meander> out;
    const double         kk = 2.343 * g.ch;
    const double         nmax = std::floor( ( ( L - 2 * g.m ) / g.S + 1 ) / 2 );

    for( double cap : { g.Amax, g.Amax / 2, g.Amax / 4, g.Amax / 8, g.Amin } )
    {
        if( cap < g.Amin - 1e-9 || nmax < 1 )
            continue;

        double n = std::min( nmax, std::max( 1.0, std::ceil( left / ( 2 * cap - kk ) ) ) );
        double A = std::min( cap, ( left / n + kk ) / 2 );

        if( A < g.Amin )
        {
            A = g.Amin;

            if( n * ( 2 * A - kk ) > left + tol )
                n = std::floor( ( left + tol ) / ( 2 * A - kk ) );

            if( n < 1 )
                continue;
        }

        for( double side : { 1.0, -1.0 } )
            out.push_back( { humps( a, b, (int) n, A, g.S, g.ch, side ), n * ( 2 * A - kk ) } );
    }

    if( left < 2 * g.Amin - kk + tol )
    {
        for( int n : { 1, 2, 3 } )
        {
            const double h = left / ( 0.8284 * n ), r = std::max( g.hmin * 2, 0.2 );

            if( h < g.hmin || h > g.Amax || n * ( 2 * h + r ) + ( n - 1 ) * r + 2 * g.m > L )
                continue;

            for( double side : { 1.0, -1.0 } )
                out.push_back( { bumps( a, b, n, h, r, side ), left } );
        }
    }

    return out;
}

double Router::lenOf( const Conn& c )
{
    double len = 0;

    for( const ObstacleP& o : c.shapes )
    {
        const Shape& sh = *o->shape;

        if( sh.t == Shape::SEG )
            len += jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] );
    }

    return len;
}

} // namespace AR
} // namespace ANALYSIS
