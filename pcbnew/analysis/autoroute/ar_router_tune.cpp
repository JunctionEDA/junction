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

// router/route.ts, lines 1273 to 1413: length matching with serpentines.

#include <unordered_set>
#include <regex>

#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

const auto RE = std::regex::ECMAScript;
const auto REI = std::regex::ECMAScript | std::regex::icase;

/// String.prototype.replace with a regex that has no g flag: the first match only.
std::string replaceFirst( const std::string& s, const std::regex& re )
{
    return std::regex_replace( s, re, "", std::regex_constants::format_first_only );
}

struct Member
{
    std::vector<std::string> nets;
    PairP                    pr;
    std::vector<ConnP>       conns;
};

struct Group
{
    std::string           name;
    std::vector<Member>   members;
    double                tol = 0;
    std::optional<double> length;
};

struct Mem
{
    JsMap<int, std::vector<Member>> lanes;
    std::vector<Member>             cmd;
};

} // namespace

/// A serpentine keeps its distance from its own net as it does from any other: the humps `add` that replace piece `i`
/// of the track `keep` must stay `clr` clear of the rest of that track, of the net's other routes and of the net's
/// copper already on the board (an earlier serpentine among it).  Copper of the same net is not a clearance error, so
/// nothing else would stop a pattern being laid over another one, or over its own track.  The two lead pieces lie on
/// the old track and are not looked at; neither is the copper the piece itself ended on.
bool Router::clearOfOwn( const ConnP& c, const std::vector<ObstacleP>& keep, int i, const std::vector<ObstacleP>& add, int layer, double clr )
{
    const Shape& old = *keep[i]->shape;
    const double need = clr - 5e-5;

    if( add.size() < 3 )
        return true;

    std::vector<const Shape*> inner;

    for( size_t k = 1; k + 1 < add.size(); k++ )
        inner.push_back( add[k]->shape.get() );

    Box bb{ INF, INF, -INF, -INF };

    for( const Shape* sh : inner )
    {
        bb[0] = std::min( { bb[0], sh->a[0], sh->b[0] } ) - 0;
        bb[1] = std::min( { bb[1], sh->a[1], sh->b[1] } );
        bb[2] = std::max( { bb[2], sh->a[0], sh->b[0] } );
        bb[3] = std::max( { bb[3], sh->a[1], sh->b[1] } );
    }

    const double r = old.r, mg = need + r + 0.3;
    bb[0] -= mg;
    bb[1] -= mg;
    bb[2] += mg;
    bb[3] += mg;

    auto far_ = [&]( const Shape& sh )
    {
        Box b;

        if( sh.t == Shape::CIRCLE )
            b = { sh.x - sh.r, sh.y - sh.r, sh.x + sh.r, sh.y + sh.r };
        else if( sh.t == Shape::SEG )
            b = { std::min( sh.a[0], sh.b[0] ) - sh.r, std::min( sh.a[1], sh.b[1] ) - sh.r, std::max( sh.a[0], sh.b[0] ) + sh.r, std::max( sh.a[1], sh.b[1] ) + sh.r };
        else
            return false;

        return b[0] > bb[2] || b[2] < bb[0] || b[1] > bb[3] || b[3] < bb[1];
    };

    auto hits = [&]( const Shape& sh )
    {
        if( far_( sh ) )
            return false;

        for( const Shape* h : inner )
        {
            if( shapeGap( sh, *h ) < need )
                return true;
        }

        return false;
    };

    // the copper the old piece stood on at its ends (its pads, the via it came up through) is touched by the leads only
    auto onOld = [&]( const Shape& sh ) { return shapeGap( sh, old ) < 1e-6; };

    for( const ConnP& cc : conns )
    {
        if( cc->net != c->net || ( cc != c && !cc->nodes ) )
            continue;

        const std::vector<ObstacleP>& list = cc == c ? keep : cc->shapes;

        for( size_t k = 0; k < list.size(); k++ )
        {
            if( cc == c && (int) k == i )
                continue;

            const ObstacleP& o = list[k];

            if( !has( o->layers, layer ) )
                continue;

            if( hits( *o->shape ) )
                return false;
        }
    }

    index();
    std::unordered_set<const OEntry*> seen;

    for( double y = std::floor( bb[1] / 2 ); y <= std::floor( bb[3] / 2 ); y++ )
    {
        for( double x = std::floor( bb[0] / 2 ); x <= std::floor( bb[2] / 2 ); x++ )
        {
            const std::vector<const OEntry*>* cell = oidxAt( x, y );

            if( !cell )
                continue;

            for( const OEntry* e : *cell )
            {
                if( !seen.insert( e ).second )
                    continue;

                if( e->o->net != c->net || e->o->edge || !has( e->o->layers, layer ) )
                    continue;

                const Shape& sh = *e->o->shape;

                if( sh.t != Shape::SEG && sh.t != Shape::CIRCLE )
                {
                    if( e->bb[0] > bb[2] || e->bb[2] < bb[0] || e->bb[1] > bb[3] || e->bb[3] < bb[1] )
                        continue;

                    for( const Shape* h : inner )
                    {
                        if( shapeGap( sh, *h ) < need )
                            return false;
                    }

                    continue;
                }

                if( hits( sh ) && !( e->o->pad && onOld( sh ) ) )
                    return false;
            }
        }
    }

    return true;
}

/// Is this piece of a pair's track part of the serpentine the pair was lengthened with?
bool Router::inPairPattern( const ConnP& c, const Obstacle& o )
{
    if( !pairList )
        return false;

    PairP pr;

    for( const PairP& p : *pairList )
    {
        if( p->cp == c || p->cn == c )
        {
            pr = p;
            break;
        }
    }

    if( !pr || !pr->laid || pr->laid->tuned.empty() )
        return false;

    const PairLaid& Ld = *pr->laid;
    const Shape&    sh = *o.shape;
    const double    mx = ( sh.a[0] + sh.b[0] ) / 2, my = ( sh.a[1] + sh.b[1] ) / 2;

    for( const auto& [a, b] : Ld.tuned )
    {
        const double dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
        const double t = L2 > 0 ? std::max( 0.0, std::min( 1.0, ( ( mx - a[0] ) * dx + ( my - a[1] ) * dy ) / L2 ) ) : 0;

        if( jsHypot( mx - a[0] - t * dx, my - a[1] - t * dy ) <= Ld.d + 0.02 )
            return true;
    }

    return false;
}

/// Lengthen one track by `extra` with serpentines on its longest straight pieces; returns what is still missing.
double Router::extend( const ConnP& c, double extra, double tol )
{
    const double w = c->cls->width, clr = c->cls->clr, Amax = opts.maxAmplitude && *opts.maxAmplitude ? *opts.maxAmplitude : 3;
    const double ch = std::max( 0.1, w / 2 ), S = std::max( { w + 2 * clr, 3 * w, 2 * ch + 0.1 } ), Amin = 2 * ch + 0.05, m_ = ch + 0.1;
    double       left = extra;

    for( int round = 0; round < 6 && left > tol; round++ )
    {
        // a piece that is already part of a serpentine (this run's, or a pair's) is never tuned again: one pattern per stretch
        struct CAND
        {
            ObstacleP o;
            int       i;
            double    L;
        };

        std::vector<CAND> cand;

        for( size_t i = 0; i < c->shapes.size(); i++ )
        {
            const ObstacleP& o = c->shapes[i];
            const Shape&     sh = *o->shape;
            const double     L = sh.t == Shape::SEG && !o->tuned && !inPairPattern( c, *o ) ? jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] ) : 0;

            if( L >= S + 2 * m_ )
                cand.push_back( { o, (int) i, L } );
        }

        jsSort( cand.begin(), cand.end(), []( const CAND& x, const CAND& y ) { return x.L > y.L; } );
        bool done = false;

        for( const CAND& cd : cand )
        {
            const ObstacleP o = cd.o;
            const int       i = cd.i;
            const double    L = cd.L;
            const Shape     sh = *o->shape;
            // the whole piece first; where a hump at its end would stand on the pad or the bend the piece ends at,
            // fewer humps further in
            std::vector<Meander> tries;

            for( double mm_ : { m_, m_ + 0.4, m_ + 0.8, m_ + 1.5 } )
            {
                if( L >= S + 2 * mm_ )
                {
                    const std::vector<Meander> some = meanders( sh.a, sh.b, L, left, tol, { S, ch, Amin, Amax, mm_, std::max( 0.1, w / 2 ) } );
                    tries.insert( tries.end(), some.begin(), some.end() );
                }
            }

            for( const Meander& cand2 : tries )
            {
                const std::vector<Pt>& pts = cand2.pts;
                std::vector<ObstacleP> add;

                for( size_t k = 0; k + 1 < pts.size(); k++ )
                {
                    ObstacleP x = std::make_shared<Obstacle>();
                    x->net = c->net; x->layers = o->layers; x->shape = mk( Shape::Seg( pts[k], pts[k + 1], sh.r ) ); x->clr = o->clr; x->tuned = true;
                    add.push_back( x );
                }

                place( *c, -1 );
                const std::vector<ObstacleP> keep = c->shapes;
                c->shapes.clear();
                cur = c;
                curSoft = false;
                bool ok = true;

                for( const ObstacleP& x : add )
                {
                    if( !clearOf( *x->shape, o->layers[0], c->net, clr ) )
                    {
                        ok = false;
                        break;
                    }
                }

                ok = ok && clearOfOwn( c, keep, i, add, o->layers[0], clr );

                if( ok )
                {
                    c->shapes.assign( keep.begin(), keep.begin() + i );
                    c->shapes.insert( c->shapes.end(), add.begin(), add.end() );
                    c->shapes.insert( c->shapes.end(), keep.begin() + i + 1, keep.end() );
                }
                else
                {
                    c->shapes = keep;
                }

                place( *c, 1 );

                if( ok )
                {
                    left -= cand2.gain;
                    c->pair = true;
                    done = true;
                    break;
                }
            }

            if( done )
                break;
        }

        if( !done )
            break;
    }

    return left;
}

/// Would the pieces n0 to n0+n-2 of a pair's centre line (a serpentine just put in) come within `need` of the rest of
/// that centre line?  The pieces next to it are joined on and are not looked at.
bool Router::centreCrosses( const std::vector<Pt>& c, int n0, int n, double need )
{
    auto seg = [&]( int k ) { return Shape::Seg( c[k], c[k + 1], 0 ); };

    for( int k = n0 + 1; k < n0 + n - 2; k++ )
    {
        for( int j = 0; j + 1 < (int) c.size(); j++ )
        {
            if( j >= n0 - 1 && j <= n0 + n - 1 )
                continue;

            if( shapeGap( seg( k ), seg( j ) ) < need )
                return true;
        }
    }

    return false;
}

/// Lengthen a coupled pair: the serpentine is put on its centre line, so the two tracks swing together.
double Router::extendPair( Pair& pr, double extra, double tol )
{
    PairLaid&    Ld = *pr.laid;
    const ConnP& cp = pr.cp;
    const ConnP& cn = pr.cn;
    const double w = Ld.w, d = Ld.d, Wt = 2 * d + w, Amax = opts.maxAmplitude && *opts.maxAmplitude ? *opts.maxAmplitude : 3;
    const double ch = std::max( 0.15, 0.6 * d + 0.06 ), S = std::max( Wt + 2 * Ld.clr, 2 * ch + d + 0.1 ), Amin = 2 * ch + d + 0.05, m_ = ch + d + 0.1;
    double       left = extra;

    auto total = [&]() { return ( lenOf( *cp ) + lenOf( *cn ) ) / 2; };

    for( int round = 0; round < 6 && left > tol; round++ )
    {
        const std::vector<Pt> c = Ld.c;

        struct CAND
        {
            int    i;
            double L;
        };

        std::vector<CAND> cand;

        // one pattern per stretch: never a serpentine on a serpentine
        auto tunedPiece = [&]( const Pt& a, const Pt& b )
        {
            for( const auto& [p, q] : Ld.tuned )
            {
                if( jsHypot( p[0] - a[0], p[1] - a[1] ) < 1e-6 && jsHypot( q[0] - b[0], q[1] - b[1] ) < 1e-6 )
                    return true;
            }

            return false;
        };

        for( int i = 1; i + 2 < (int) c.size(); i++ )
        {
            const double L = jsHypot( c[i + 1][0] - c[i][0], c[i + 1][1] - c[i][1] );

            if( L >= S + 2 * m_ && !tunedPiece( c[i], c[i + 1] ) )
                cand.push_back( { i, L } );
        }

        jsSort( cand.begin(), cand.end(), []( const CAND& x, const CAND& y ) { return x.L > y.L; } );
        bool done = false;

        for( const CAND& cd : cand )
        {
            const int i = cd.i;

            for( const Meander& cand2 : meanders( c[i], c[i + 1], cd.L, left, tol, { S, ch, Amin, Amax, m_, 0.6 * d + 0.06 } ) )
            {
                std::vector<Pt> c2( c.begin(), c.begin() + i );
                c2.insert( c2.end(), cand2.pts.begin(), cand2.pts.end() );
                c2.insert( c2.end(), c.begin() + i + 2, c.end() );
                const double before = total();
                place( *cp, -1 );
                place( *cn, -1 );
                const std::vector<ObstacleP> kp = cp->shapes, kn = cn->shapes;
                cp->shapes.clear();
                cn->shapes.clear();
                PairTracks r;

                if( centreCrosses( c2, i, (int) cand2.pts.size(), Wt + Ld.clr ) )
                    r.why = "the serpentine would run over the pair's own track";
                else
                    r = pairTracks( pr, c2, Ld.l, w, d, Ld.clr, Ld.sgn, Ld.lead );

                if( !r.why.empty() )
                {
                    cp->shapes = kp;
                    cn->shapes = kn;
                    place( *cp, 1 );
                    place( *cn, 1 );
                    continue;
                }

                for( size_t k = 0; k + 1 < cand2.pts.size(); k++ )
                    Ld.tuned.push_back( { cand2.pts[k], cand2.pts[k + 1] } );

                auto set = [&]( const ConnP& cc, const std::vector<Pt>& t )
                {
                    for( size_t k = 0; k + 1 < t.size(); k++ )
                    {
                        if( jsHypot( t[k + 1][0] - t[k][0], t[k + 1][1] - t[k][1] ) > 1e-4 )
                        {
                            ObstacleP o = std::make_shared<Obstacle>();
                            o->net = cc->net; o->layers = { Ld.l }; o->shape = mk( Shape::Seg( t[k], t[k + 1], pairWidth( pr, t, (int) k, w, Ld.clr ) / 2 ) );
                            o->clr = cc->cls->clr;
                            cc->shapes.push_back( o );
                        }
                    }

                    place( *cc, 1 );
                };

                set( cp, r.tp );
                set( cn, r.tn );
                Ld.c = c2;
                left -= total() - before;
                done = true;
                break;
            }

            if( done )
                break;
        }

        if( !done )
            break;
    }

    return left;
}

/// Bring the members of each matched group to one length, then take out what skew is left inside each pair.
void Router::tune()
{
    auto tolOf = []( const std::optional<double>& t ) { return t && *t > 0 ? *t : 0.25; };
    std::vector<PairP> pairs;

    if( pairList )
    {
        for( const PairP& pr : *pairList )
        {
            if( pr->cp->pair && pr->cn->pair && pr->laid && pr->cp->nodes && pr->cn->nodes )
                pairs.push_back( pr );
        }
    }

    auto lenM = [&]( const Member& mb )
    {
        if( mb.pr )
            return ( lenOf( *mb.pr->cp ) + lenOf( *mb.pr->cn ) ) / 2;

        double a = 0;

        for( const ConnP& c : mb.conns )
            a += c->nodes ? lenOf( *c ) : 0;

        return a;
    };

    auto routedOf = []( const NetInfoP& net )
    {
        std::vector<ConnP> out;

        for( const ConnP& c : net->conns )
        {
            if( c->nodes )
                out.push_back( c );
        }

        return out;
    };

    auto pairMember = []( const PairP& pr ) { return Member{ { pr->p->key, pr->n->key }, pr, { pr->cp, pr->cn } }; };
    auto inList = []( const std::vector<std::string>& v, const std::string& k ) { return std::find( v.begin(), v.end(), k ) != v.end(); };

    std::vector<Group> groups;

    for( const MatchSpec& g : opts.match )
    {
        std::vector<Member>   members;
        std::set<std::string> taken;

        for( const PairP& pr : pairs )
        {
            if( inList( g.nets, pr->p->key ) && inList( g.nets, pr->n->key ) )
            {
                members.push_back( pairMember( pr ) );
                taken.insert( pr->p->key );
                taken.insert( pr->n->key );
            }
        }

        for( const std::string& k : g.nets )
        {
            if( taken.count( k ) )
                continue;

            const NetInfoP net = netOf( k );

            if( net && !routedOf( net ).empty() )
                members.push_back( Member{ { k }, nullptr, routedOf( net ) } );
        }

        if( !members.empty() )
        {
            std::string name;

            for( size_t i = 0; i < g.nets.size(); i++ )
                name += ( i ? ", " : "" ) + g.nets[i];

            groups.push_back( { name, members, tolOf( g.tolerance ), g.length } );
        }
    }

    // the lanes of one bus (HDMI_D0 to D2 and the clock, ETH_TX and ETH_RX): pairs that share the name in front of the lane
    std::set<std::string> planned;

    for( const MatchSpec& g : opts.match )
        planned.insert( g.nets.begin(), g.nets.end() );

    static const std::regex tilde( "~.*$", RE ), laneRe( R"([_\-]?(D|TX|RX|TD|RD|CLK|CK|LANE|L|MDI|DATA|TMDS)?_?\d*$)", REI ), trail( R"([_\-]+$)", RE );
    JsMap<std::string, std::vector<Member>> bus;

    for( const PairP& pr : pairs )
    {
        if( planned.count( pr->p->key ) )
            continue;

        const std::string k = replaceFirst( replaceFirst( replaceFirst( pairName( pr->p->key )->base, tilde ), laneRe ), trail );

        if( k.empty() || k == "/" )
            continue;

        bus.at( k ).push_back( pairMember( pr ) );
    }

    for( auto& [k, members] : bus )
    {
        if( members.size() > 1 )
            groups.push_back( { k, members, 0.25, std::nullopt } );
    }

    // DDR memory: each byte lane (DQ0-7 with its DM, DQ8-15 ...) to the length of its strobe pair, and the address,
    // bank and command lines as one group to the length of the clock pair; a group per memory (the name in front)
    {
        static const std::regex path( "^.*/", RE ), dqs( R"(^(.*?)_?(?:L|U)?DQS_?(\d*)_?$)", REI ), udqs( "UDQS", REI ),
                ck( R"(^(.*?)_?(?:CK|CLK|MEM_?CLK)_?\d?_?$)", REI ), ddr( "DDR|MEM|SDRAM|DRAM", REI ), dq( R"(^(.*?)_?DQ_?(\d+)$)", REI ),
                dqm( R"(^(.*?)_?(?:L|U)?DQM?_?(\d*)$)", REI ), dm( "DM|DQM", REI ), udm( "UDM", REI ),
                cmdRe( R"(^(.*?)_?(A\d+|BA\d|RAS|CAS|WE|CS\d?|CKE\d?|ODT\d?|RESET)_?N?$)", REI );

        auto bare = [&]( const std::string& k ) { return replaceFirst( k, path ); };

        JsMap<std::string, Mem>                     memOf;
        std::set<std::string>                       hasMem;
        std::vector<std::pair<std::string, Member>> later;

        auto lane = [&]( const std::string& pre, int n ) -> std::vector<Member>& { return memOf.at( pre ).lanes.at( n ); };

        for( const PairP& pr : pairs )
        {
            if( planned.count( pr->p->key ) )
                continue;

            const std::string b = bare( replaceFirst( pairName( pr->p->key )->base, tilde ) );
            std::smatch       q;

            if( std::regex_search( b, q, dqs ) )
            {
                const std::string pre = q[1].str(), n = q[2].str();
                lane( pre, !n.empty() ? std::stoi( n ) : std::regex_search( b, udqs ) ? 1 : 0 ).push_back( pairMember( pr ) );
                hasMem.insert( pre );
                continue;
            }

            if( std::regex_search( b, q, ck ) )
            {
                const std::string pre = q[1].str();

                if( std::regex_search( pr->p->key + pre, ddr ) || memOf.has( pre ) )
                {
                    std::vector<Member>& cmd = memOf.at( pre ).cmd;
                    cmd.insert( cmd.begin(), pairMember( pr ) );
                    hasMem.insert( pre );
                }
            }
        }

        for( const NetInfoP& net : nets )
        {
            if( planned.count( net->key ) || routedOf( net ).empty() )
                continue;

            bool paired = false;

            if( pairList )
            {
                for( const PairP& pr : *pairList )
                {
                    if( pr->p == net || pr->n == net )
                        paired = true;
                }
            }

            if( paired )
                continue;

            const std::string b = bare( net->key );
            const Member      mb{ { net->key }, nullptr, routedOf( net ) };
            std::smatch       q;

            if( std::regex_search( b, q, dq ) )
            {
                lane( q[1].str(), (int) std::floor( std::stod( q[2].str() ) / 8 ) ).push_back( mb );
                continue;
            }

            if( std::regex_search( b, q, dqm ) && std::regex_search( b, dm ) )
            {
                const std::string n = q[2].str();
                lane( q[1].str(), !n.empty() ? std::stoi( n ) : std::regex_search( b, udm ) ? 1 : 0 ).push_back( mb );
                continue;
            }

            if( std::regex_search( b, q, cmdRe ) )
                later.push_back( { q[1].str(), mb } );
        }

        for( auto& [pre, mb] : later )
        {
            if( memOf.has( pre ) )
                memOf.at( pre ).cmd.push_back( mb );
        }

        for( auto& [pre, mem] : memOf )
        {
            if( !hasMem.count( pre ) )
                continue;

            const std::string nm = !pre.empty() ? pre : std::string( "DDR" );

            for( auto& [n, members] : mem.lanes )
            {
                if( members.size() > 1 )
                    groups.push_back( { nm + " byte lane " + std::to_string( n ), members, 0.5, std::nullopt } );
            }

            if( mem.cmd.size() > 1 )
                groups.push_back( { nm + " address and command", mem.cmd, 1, std::nullopt } );
        }
    }

    for( Group& g : groups )
    {
        std::vector<double> before;

        for( const Member& mb : g.members )
            before.push_back( lenM( mb ) );

        const double target = g.length && *g.length > 0 ? *g.length : *std::max_element( before.begin(), before.end() );
        MatchReport  rep;
        rep.group = g.name;
        rep.target = jsFixed( target, 3 );
        rep.tolerance = g.tol;

        for( size_t i = 0; i < g.members.size(); i++ )
        {
            Member&      mb = g.members[i];
            const double need = target - before[i];
            double       left = need;

            if( need > g.tol )
            {
                if( mb.pr )
                {
                    left = extendPair( *mb.pr, need, g.tol / 2 );
                }
                else
                {
                    std::vector<ConnP> sorted = mb.conns;
                    jsSort( sorted.begin(), sorted.end(), []( const ConnP& a, const ConnP& b ) { return lenOf( *a ) > lenOf( *b ); } );
                    left = extend( sorted[0], need, g.tol / 2 );
                }
            }

            const double now = lenM( mb );
            const bool   ok = std::fabs( target - now ) <= g.tol + 1e-6;
            MatchMember  mr;
            mr.nets = mb.nets; mr.before = jsFixed( before[i], 3 ); mr.length = jsFixed( now, 3 ); mr.matched = ok;

            if( !ok )
                mr.note = need < 0 ? std::string( "longer than the length asked for" )
                                   : "no room for " + jsToFixed( left, 2 ) + " mm more of serpentine beside its track";

            rep.members.push_back( mr );
        }

        matchReports.push_back( rep );
    }

    const double skewTol = opts.skewTolerance ? *opts.skewTolerance : 0.1;

    for( const PairP& pr : pairs )
    {
        const double lp = lenOf( *pr->cp ), ln = lenOf( *pr->cn );

        if( std::fabs( lp - ln ) > skewTol )
            extend( lp < ln ? pr->cp : pr->cn, std::fabs( lp - ln ), skewTol / 2 );

        if( PairReport* rep = pairReports.get( std::to_string( pr->cp->id ) + "/" + std::to_string( pr->cn->id ) ) )
        {
            rep->lengthP = jsFixed( lenOf( *pr->cp ), 3 );
            rep->lengthN = jsFixed( lenOf( *pr->cn ), 3 );
            rep->skew = jsFixed( std::fabs( *rep->lengthP - *rep->lengthN ), 3 );
        }
    }

    oidx.reset();
}

} // namespace AR
} // namespace ANALYSIS
