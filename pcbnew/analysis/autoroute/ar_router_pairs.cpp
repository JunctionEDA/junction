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

// router/route.ts, lines 945 to 1160: differential pairs laid as one coupled run.

#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

void Router::layPairs()
{
    if( !opts.pairs )
        return;

    if( !pairList )
        pairList = findPairs();

    for( const PairP& pr : *pairList )
    {
        if( pr->cp->nodes || pr->cn->nodes )
            continue;

        const std::string key = std::to_string( pr->cp->id ) + "/" + std::to_string( pr->cn->id );
        const std::string why = layPair( *pr );

        if( !why.empty() )
        {
            PairReport rep;
            rep.p = pr->p->key; rep.n = pr->n->key; rep.coupled = false; rep.reason = why;
            pairReports.set( key, rep );
        }

        // a short hop (pads up to 6 mm apart, as from a connector to the ESD part beside it) is too short to need
        // coupling: each line goes straight, the second along the first
        const double longest = std::max( pr->cp->len, pr->cn->len );

        if( !why.empty() && ( longest <= 6 || ( Rx( why, "too close together|turn is too tight|fan-out to the pads", false ) && longest <= 12 ) ) )
        {
            pr->cp->pairOnly.reset();
            pr->cn->pairOnly.reset();
            pr->cp->partner = pr->cn;
            pr->cn->partner = pr->cp;
        }
        else if( !why.empty() )
        {
            pr->cp->pairOnly = why;
            pr->cn->pairOnly = why;
        }
        else
        {
            pr->cp->pairOnly.reset();
            pr->cn->pairOnly.reset();
        }
    }
}

/// A pair whose two ends are on different layers: a via pair side by side just off the pads of one end, a short
/// fan-out from those pads to the vias on their own layer, and from the vias the pair goes on as one coupled run on
/// the other end's layer.  Both lines change layer at the same place through matched vias.
std::string Router::layPairVias( Pair& pr )
{
    const ConnP& cp = pr.cp;
    const ConnP& cn = pr.cn;
    const double w = std::min( cp->cls->width, cn->cls->width ), clr = std::max( cp->cls->clr, cn->cls->clr ),
                 gap = std::max( { clr, opts.pairGap ? *opts.pairGap : 0.0, zGap.value( pr.p->key, 0 ) } );
    const double viaD = std::max( cp->cls->viaD, cn->cls->viaD ), drill = std::max( cp->cls->viaDrill, cn->cls->viaDrill ),
                 clrV = std::max( clr, G.holeClr + HOLE_SLACK - ( viaD - drill ) / 2 ), pitch = viaD + std::max( clrV, gap );
    std::vector<int> all;

    for( size_t l = 0; l < G.layers.size(); l++ )
    {
        if( G.routable[l] )
            all.push_back( (int) l );
    }

    if( !allowVias || !pr.p->guide.allowVias || !pr.n->guide.allowVias )
        return "its pads are not all on one layer and vias are not allowed";

    auto nEnd = [&]( bool isA ) { return pr.swap ? !isA : isA; };
    auto at = []( const ConnP& c, bool isA ) -> AnchorP& { return isA ? c->a : c->b; };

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

    std::string why = "its pads are not all on one layer, and there is no room for a via pair beside them";

    for( bool end : { false, true } )   // the via pair at one end ("b" first); the coupled run on the other end's layer
    {
        const bool    other = !end;
        const AnchorP pv = at( cp, end ), nv = at( cn, nEnd( end ) ), po = at( cp, other ), no = at( cn, nEnd( other ) );
        std::vector<int> mine, run;

        for( int l : all )
        {
            if( has( pv->layers, l ) && has( nv->layers, l ) )
                mine.push_back( l );

            if( has( po->layers, l ) && has( no->layers, l ) )
                run.push_back( l );
        }

        if( mine.empty() || run.empty() )
            continue;

        const int    lv = mine[0];
        const double mx = ( pv->p[0] + nv->p[0] ) / 2, my = ( pv->p[1] + nv->p[1] ) / 2;
        double       ux = nv->p[0] - pv->p[0], uy = nv->p[1] - pv->p[1];
        const double h = jsHypot( ux, uy );

        if( h < 1e-6 )
            continue;

        ux /= h;
        uy /= h;
        const double tx = ( po->p[0] + no->p[0] ) / 2 - mx, ty = ( po->p[1] + no->p[1] ) / 2 - my;
        double       ex = -uy, ey = ux;

        if( ex * tx + ey * ty < 0 )
        {
            ex = -ex;
            ey = -ey;
        }

        const double s1 = std::max( half( *pv ), half( *nv ) ) + clr + viaD / 2;

        for( double t : { s1, s1 + 0.3, s1 + 0.6, s1 + 1, s1 + 1.6, s1 + 2.4, s1 + 3.2, s1 + 4 } )
        {
            for( double side : { 0.0, 0.5, -0.5, 1.0, -1.0, 1.6, -1.6, 2.4, -2.4 } )
            {
                for( int dir : { 1, -1 } )
                {
                    for( bool bend : { false, true } )
                    {
                        const double cx = mx + ex * t * dir + ux * side, cy = my + ey * t * dir + uy * side;

                        auto cell = [&]( double x, double y )
                        {
                            return std::array<int, 2>{ (int) jsRound( ( x - G.ox ) / G.g ), (int) jsRound( ( y - G.oy ) / G.g ) };
                        };

                        const std::array<int, 2> kp = cell( cx - ux * pitch / 2, cy - uy * pitch / 2 ), kn = cell( cx + ux * pitch / 2, cy + uy * pitch / 2 );
                        const Pt                 vp = mm( kp[0], kp[1] ), vn = mm( kn[0], kn[1] );

                        if( jsHypot( vp[0] - vn[0], vp[1] - vn[1] ) < viaD + clr - 1e-6 )
                            continue;

                        auto via = [&]( const Pt& q ) { return Shape::Circle( q[0], q[1], viaD / 2 ); };
                        auto stub = [&]( const Pt& a, const Pt& b ) { return Shape::Seg( a, b, w / 2 ); };

                        // each line leaves its pad straight out past the pad's end, then turns to its via
                        auto fan = [&]( const Anchor& a, const Pt& v )
                        {
                            const double o = half( a ) + w / 2 + 0.05;
                            const Pt     q{ r6( a.p[0] + ex * dir * o ), r6( a.p[1] + ey * dir * o ) };

                            if( !bend || ( q[0] - a.p[0] ) * ( v[0] - a.p[0] ) + ( q[1] - a.p[1] ) * ( v[1] - a.p[1] ) < o * o )
                                return std::vector<Shape>{ stub( a.p, v ) };

                            return std::vector<Shape>{ stub( a.p, q ), stub( q, v ) };
                        };

                        const std::vector<Shape> sp = fan( *pv, vp ), sn = fan( *nv, vn );

                        auto gapOK = [&]( const std::vector<Shape>& xs, const std::vector<Shape>& ys )
                        {
                            for( const Shape& x : xs )
                            {
                                for( const Shape& y : ys )
                                {
                                    if( !( shapeGap( x, y ) >= clr - 1e-4 ) )
                                        return false;
                                }
                            }

                            return true;
                        };

                        if( !gapOK( sp, sn ) || !gapOK( sp, { via( vn ) } ) || !gapOK( sn, { via( vp ) } ) )
                            continue;

                        auto allClear = [&]( const Shape& v, const std::string& net )
                        {
                            for( int l : all )
                            {
                                if( !clearOf( v, l, net, clrV ) )
                                    return false;
                            }

                            return true;
                        };

                        auto eachClear = [&]( const std::vector<Shape>& xs, const std::string& net )
                        {
                            for( const Shape& x : xs )
                            {
                                if( !clearOf( x, lv, net, clr ) )
                                    return false;
                            }

                            return true;
                        };

                        cur = cp;
                        curSoft = false;

                        if( !allClear( via( vp ), pr.p->key ) || !eachClear( sp, pr.p->key ) )
                            continue;

                        cur = cn;

                        if( !allClear( via( vn ), pr.n->key ) || !eachClear( sn, pr.n->key ) )
                            continue;

                        // the vias stand in for that end's pads while the coupled run is laid
                        const AnchorP keepP = at( cp, end ), keepN = at( cn, nEnd( end ) );

                        auto standIn = [&]( const Pt& v, const AnchorP& keep )
                        {
                            AnchorP a = std::make_shared<Anchor>();
                            a->p = v; a->layers = run; a->shape = mk( via( v ) ); a->cluster = keep->cluster; a->grp = keep->grp;
                            return a;
                        };

                        at( cp, end ) = standIn( vp, keepP );
                        at( cn, nEnd( end ) ) = standIn( vn, keepN );
                        std::string r = layPair( pr );
                        at( cp, end ) = keepP;
                        at( cn, nEnd( end ) ) = keepN;

                        if( r == "the two ends are too close together for a coupled run" && !run.empty() )
                        {
                            // the vias are right by the other end's pads: two short straight tracks
                            const int   l = run[0];
                            const Shape tp = stub( vp, po->p ), tn = stub( vn, no->p );
                            cur = cp;
                            const bool okP = shapeGap( tp, tn ) >= clr - 1e-4 && shapeGap( tp, via( vn ) ) >= clr - 1e-4
                                             && shapeGap( tn, via( vp ) ) >= clr - 1e-4 && clearOf( tp, l, pr.p->key, clr );
                            cur = cn;
                            const bool okN = okP && clearOf( tn, l, pr.n->key, clr );

                            if( okN )
                            {
                                auto set = [&]( const ConnP& c, const Shape& sh )
                                {
                                    const std::array<int, 2> ca = cell( sh.a[0], sh.a[1] ), cb = cell( sh.b[0], sh.b[1] );
                                    std::vector<Node>        nodes{ { ca[0], ca[1], l }, { cb[0], cb[1], l } };
                                    ObstacleP                o = std::make_shared<Obstacle>();
                                    o->net = c->net; o->layers = { l }; o->shape = mk( sh ); o->clr = c->cls->clr;
                                    c->shapes = { o };
                                    c->nodes = std::make_shared<std::vector<Node>>( nodes );
                                    c->viaCells.clear();
                                    c->stubs.clear();
                                    c->feat = featuresOf( G, nodes, pref );
                                    c->landed = -1;
                                    c->zoneEnd = false;
                                    c->pair = true;
                                    c->rips = 99;
                                    c->why.reset();
                                    place( *c, 1 );
                                };

                                set( cp, tp );
                                set( cn, tn );
                                const double lp = jsHypot( tp.a[0] - tp.b[0], tp.a[1] - tp.b[1] ), ln = jsHypot( tn.a[0] - tn.b[0], tn.a[1] - tn.b[1] );
                                PairReport   rep;
                                rep.p = pr.p->key; rep.n = pr.n->key; rep.coupled = true; rep.layer = G.layers[l]; rep.width = w;
                                rep.gap = jsFixed( gap, 4 ); rep.lengthP = jsFixed( lp, 3 ); rep.lengthN = jsFixed( ln, 3 );
                                rep.skew = jsFixed( std::fabs( lp - ln ), 3 );
                                pairReports.set( std::to_string( cp->id ) + "/" + std::to_string( cn->id ), rep );
                                r.clear();
                            }
                        }

                        if( !r.empty() )
                        {
                            why = "its pads are not all on one layer, and from the via pair: " + r;
                            continue;
                        }

                        // the run must keep clear of the other line's via and fan-out too
                        auto crowds = [&]( const ConnP& c, const Pt& otherVia, const std::vector<Shape>& otherFan )
                        {
                            for( const ObstacleP& o : c->shapes )
                            {
                                if( shapeGap( *o->shape, via( otherVia ) ) < clr - 1e-4 || ( o->layers[0] == lv && !gapOK( { *o->shape }, otherFan ) ) )
                                    return true;
                            }

                            return false;
                        };

                        if( crowds( cp, vn, sn ) || crowds( cn, vp, sp ) )
                        {
                            rip( cp );
                            rip( cn );
                            pairReports.erase( std::to_string( cp->id ) + "/" + std::to_string( cn->id ) );
                            why = "its pads are not all on one layer, and the run would crowd the via pair";
                            continue;
                        }

                        auto add = [&]( const ConnP& c, const std::vector<Shape>& sh, const Pt& v, const std::array<int, 2>& k )
                        {
                            place( *c, -1 );
                            double len = 0;

                            for( const Shape& x : sh )
                            {
                                ObstacleP o = std::make_shared<Obstacle>();
                                o->net = c->net; o->layers = { lv }; o->shape = mk( x ); o->clr = c->cls->clr;
                                c->shapes.push_back( o );
                                len += jsHypot( x.a[0] - x.b[0], x.a[1] - x.b[1] );
                            }

                            ObstacleP o = std::make_shared<Obstacle>();
                            o->net = c->net; o->layers = all; o->shape = mk( via( v ) ); o->clr = clrV;
                            c->shapes.push_back( o );
                            c->viaCells = { k[1] * G.W + k[0] };
                            place( *c, 1 );
                            return len;
                        };

                        const double ap = add( cp, sp, vp, kp ), an = add( cn, sn, vn, kn );

                        if( PairReport* rep = pairReports.get( std::to_string( cp->id ) + "/" + std::to_string( cn->id ) ) )
                        {
                            rep->lengthP = jsFixed( ( rep->lengthP ? *rep->lengthP : 0 ) + ap, 3 );
                            rep->lengthN = jsFixed( ( rep->lengthN ? *rep->lengthN : 0 ) + an, 3 );
                            rep->skew = jsFixed( std::fabs( *rep->lengthP - *rep->lengthN ), 3 );
                            rep->vias = 2;
                        }

                        return "";
                    }
                }
            }
        }
    }

    return why;
}

/// The width of each piece of one line of a pair: the coupled run at `w`, the two short fan-out pieces at its ends
/// necked down where the chip's pins stand closer than two tracks and a gap (a USB pair into a 0.4 mm QFN).
double Router::pairWidth( const Pair& pr, const std::vector<Pt>& t, int k, double w, double clr )
{
    if( k != 0 && k != (int) t.size() - 2 )
        return w;

    const ConnP&  cp = pr.cp;
    const ConnP&  cn = pr.cn;
    const AnchorP a0 = k == 0 ? cp->a : cp->b, a1 = k == 0 ? ( pr.swap ? cn->b : cn->a ) : ( pr.swap ? cn->a : cn->b );
    const double  pitch = jsHypot( a0->p[0] - a1->p[0], a0->p[1] - a1->p[1] );
    const double  floor_ = std::max( s.minTrackWidth, 0.1 );
    return std::max( floor_, std::min( w, std::floor( ( pitch - clr ) * 1000 - 1e-6 ) / 1000 ) );
}

/// The two tracks of a pair from its centre line: each a constant distance to one side, mitred at the turns, and
/// fanned to its own pads at the ends, checked exactly against each other and against everything around.  Returns
/// the two polylines, or why they cannot be.
PairTracks Router::pairTracks( Pair& pr, const std::vector<Pt>& c, int l, double w, double d, double clr, double sgn, const std::vector<Lead>& lead )
{
    const ConnP&   cp = pr.cp;
    const ConnP&   cn = pr.cn;
    const PairEnds E4 = pairEnds( pr );
    const int      cl = (int) c.size();

    auto dir = [&]( int i ) -> Pt
    {
        const double x = c[i + 1][0] - c[i][0], y = c[i + 1][1] - c[i][1], h = jsHypot( x, y );
        return { x / h, y / h };
    };

    auto off = [&]( double sg ) -> std::optional<std::vector<Pt>>
    {
        std::vector<Pt> out;

        for( int i = 0; i < cl; i++ )
        {
            const Pt     u0 = i > 0 ? dir( i - 1 ) : dir( 0 ), u1 = i < cl - 1 ? dir( i ) : dir( cl - 2 );
            const Pt     n0{ -u0[1], u0[0] }, n1{ -u1[1], u1[0] };
            const double k = 1 + n0[0] * n1[0] + n0[1] * n1[1];

            if( k < 0.2 )
                return std::nullopt;

            out.push_back( { r6( c[i][0] + sg * d * ( n0[0] + n1[0] ) / k ), r6( c[i][1] + sg * d * ( n0[1] + n1[1] ) / k ) } );
        }

        for( size_t i = 0; i + 1 < out.size(); i++ )
        {
            const Pt u = dir( (int) i );

            if( ( out[i + 1][0] - out[i][0] ) * u[0] + ( out[i + 1][1] - out[i][1] ) * u[1] < 0.02 )
                return std::nullopt;   // a piece too short to carry the turn
        }

        return out;
    };

    auto segs = [&]( const std::vector<Pt>& t )
    {
        std::vector<Shape> o;

        for( size_t i = 0; i + 1 < t.size(); i++ )
        {
            if( jsHypot( t[i + 1][0] - t[i][0], t[i + 1][1] - t[i][1] ) > 1e-4 )
                o.push_back( Shape::Seg( t[i], t[i + 1], pairWidth( pr, t, (int) i, w, clr ) / 2 ) );
        }

        return o;
    };

    const std::optional<std::vector<Pt>> op = off( sgn ), on = off( -sgn );

    if( !op || !on )
        return { "a turn is too tight for the pair", {}, {} };

    auto out = []( const Anchor& a, const Lead& ld ) -> Pt { return { r6( a.p[0] + ld.e[0] * ld.s ), r6( a.p[1] + ld.e[1] * ld.s ) }; };

    std::vector<Pt> tp{ E4.Pa->p, out( *E4.Pa, lead[0] ) }, tn{ E4.Na->p, out( *E4.Na, lead[0] ) };
    tp.insert( tp.end(), op->begin(), op->end() );
    tp.push_back( out( *E4.Pb, lead[1] ) );
    tp.push_back( E4.Pb->p );
    tn.insert( tn.end(), on->begin(), on->end() );
    tn.push_back( out( *E4.Nb, lead[1] ) );
    tn.push_back( E4.Nb->p );

    if( pr.esc )   // each line's own piece from its pad to where the pair gathers, at both ends
    {
        const PairEsc&                     E = *pr.esc;
        const std::vector<std::vector<Pt>> core{ tp, tn };

        auto join = []( const std::vector<Pt>& legA, const std::vector<Pt>& t, const std::vector<Pt>& legB )
        {
            std::vector<Pt> o = jsSlice( legA, 0, -1 );
            o.insert( o.end(), t.begin(), t.end() );
            std::vector<Pt> rev( legB.rbegin(), legB.rend() );
            const std::vector<Pt> tail = jsSlice( rev, 1 );
            o.insert( o.end(), tail.begin(), tail.end() );
            return o;
        };

        tp = join( E.a.legP, tp, E.b.legP );
        tn = join( E.a.legN, tn, E.b.legN );

        // the coupled run never comes back over the pieces it started from
        auto sg = [&]( const std::vector<Pt>& t )
        {
            std::vector<Shape> o;

            for( size_t i = 0; i + 1 < t.size(); i++ )
                o.push_back( Shape::Seg( t[i], t[i + 1], w / 2 ) );

            return o;
        };

        for( int k = 0; k < 2; k++ )
        {
            const std::vector<Shape> run = jsSlice( sg( core[k] ), 2, -2 );

            for( const std::vector<Pt>* leg : { k == 0 ? &E.a.legP : &E.a.legN, k == 0 ? &E.b.legP : &E.b.legN } )
            {
                for( const Shape& a : jsSlice( sg( *leg ), 0, -2 ) )
                {
                    for( const Shape& b : run )
                    {
                        if( shapeGap( a, b ) < clr - 1e-4 )
                            return { "the pair would run back over the tracks it leaves its pads on", {}, {} };
                    }
                }
            }
        }
    }

    const std::vector<Shape> sp = segs( tp ), sn = segs( tn );

    for( const Shape& a : sp )
    {
        for( const Shape& b : sn )
        {
            if( shapeGap( a, b ) < clr - 1e-4 )
                return { "the fan-out to the pads brings the two tracks too close", {}, {} };
        }
    }

    cur = std::make_shared<Conn>( *cp );
    curSoft = false;

    for( const Shape& sh : sp )
    {
        if( !clearOf( sh, l, pr.p->key, cp->cls->clr ) )
            return { "a piece of the pair would not keep its clearance", {}, {} };
    }

    for( const Shape& sh : sn )
    {
        if( !clearOf( sh, l, pr.n->key, cn->cls->clr ) )
            return { "a piece of the pair would not keep its clearance", {}, {} };
    }

    return { "", tp, tn };
}

/// The four ends of a pair: its pads, or where it gathers after leaving them uncoupled (pr.esc).
PairEnds Router::pairEnds( const Pair& pr )
{
    const ConnP& cp = pr.cp;
    const ConnP& cn = pr.cn;

    if( pr.esc )
        return { pr.esc->a.P, pr.esc->b.P, pr.esc->a.N, pr.esc->b.N };

    return { cp->a, cp->b, pr.swap ? cn->b : cn->a, pr.swap ? cn->a : cn->b };
}

} // namespace AR
} // namespace ANALYSIS
