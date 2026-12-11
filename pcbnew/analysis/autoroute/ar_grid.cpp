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

// router/grid.ts and router/weights.ts, line for line.

#include "ar_grid.h"

namespace ANALYSIS
{
namespace AR
{

const int DX[8] = { 1, 1, 0, -1, -1, -1, 0, 1 };
const int DY[8] = { 0, 1, 1, 1, 0, -1, -1, -1 };

Weights TrainedWeights()
{
    Weights w;
    // <trained> (written by server/scripts/router-train.mjs --write, with weights.ts)
    w.length = 1; w.via = 4.66; w.bend45 = 0.05; w.bend90 = 3.13; w.wrongDir = 0; w.viaLevel = 1; w.extraLevels = 2; w.mitre = 1.22;
    // </trained>
    return w;
}

double distSeg( double px, double py, double x1, double y1, double x2, double y2 )
{
    const double dx = x2 - x1, dy = y2 - y1;
    const double l2 = dx * dx + dy * dy;
    double       t = l2 ? ( ( px - x1 ) * dx + ( py - y1 ) * dy ) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return jsHypot( px - ( x1 + t * dx ), py - ( y1 + t * dy ) );
}

bool pointInPoly( const std::vector<Pt>& pts, double x, double y )
{
    bool   inside = false;
    size_t n = pts.size();

    for( size_t i = 0, j = n - 1; i < n; j = i++ )
    {
        const double xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];

        if( ( yi > y ) != ( yj > y ) && x < ( xj - xi ) * ( y - yi ) / ( yj - yi ) + xi )
            inside = !inside;
    }

    return inside;
}

double pointGap( const Shape& s, double px, double py )
{
    switch( s.t )
    {
    case Shape::CIRCLE: return std::max( 0.0, jsHypot( px - s.x, py - s.y ) - s.r );
    case Shape::SEG: return std::max( 0.0, distSeg( px, py, s.a[0], s.a[1], s.b[0], s.b[1] ) - s.r );

    case Shape::PATH:
    {
        double d = INF;

        for( size_t i = 0; i + 1 < s.pts.size(); i++ )
            d = std::min( d, distSeg( px, py, s.pts[i][0], s.pts[i][1], s.pts[i + 1][0], s.pts[i + 1][1] ) );

        return std::max( 0.0, d - s.r );
    }

    case Shape::RECT:
    {
        const double r = -s.rot * M_PI / 180, c = jsCos( r ), sn = jsSin( r );
        const double dx = px - s.x, dy = py - s.y;
        const double lx = dx * c + dy * sn, ly = -dx * sn + dy * c;
        const double rr = s.rr;
        const double hw = std::max( s.w / 2 - rr, 0.0 ), hh = std::max( s.h / 2 - rr, 0.0 );
        return std::max( 0.0, jsHypot( std::max( std::fabs( lx ) - hw, 0.0 ), std::max( std::fabs( ly ) - hh, 0.0 ) ) - rr );
    }

    case Shape::POLY:
    {
        if( pointInPoly( s.pts, px, py ) )
            return 0;

        double       d = INF;
        const size_t n = s.pts.size();

        for( size_t i = 0; i < n; i++ )
        {
            const Pt& a = s.pts[i];
            const Pt& b = s.pts[( i + 1 ) % n];
            d = std::min( d, distSeg( px, py, a[0], a[1], b[0], b[1] ) );
        }

        return d;
    }

    default: return INF;
    }
}

Box bboxOf( const Shape& s )
{
    const std::vector<Pt>* pts = nullptr;
    std::vector<Pt>        own;
    double                 o = 0;

    if( s.t == Shape::CIRCLE )
    {
        own = { { s.x, s.y } };
        pts = &own;
        o = s.r;
    }
    else if( s.t == Shape::SEG )
    {
        own = { s.a, s.b };
        pts = &own;
        o = s.r;
    }
    else if( s.t == Shape::PATH )
    {
        pts = &s.pts;
        o = s.r;
    }
    else if( s.t == Shape::POLY )
    {
        pts = &s.pts;
    }
    else
    {
        const double h = jsHypot( s.w, s.h ) / 2;
        return { s.x - h, s.y - h, s.x + h, s.y + h };
    }

    double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

    for( const Pt& p : *pts )
    {
        if( p[0] < x0 ) x0 = p[0];
        if( p[0] > x1 ) x1 = p[0];
        if( p[1] < y0 ) y0 = p[1];
        if( p[1] > y1 ) y1 = p[1];
    }

    return { x0 - o, y0 - o, x1 + o, y1 + o };
}

namespace
{

/// Long strokes are stamped in short pieces so each piece's bounding box stays tight.
void pieces( const Shape& s, std::vector<Shape>& out )
{
    const double CH = 1.5;

    auto cut = [&]( const Pt& a, const Pt& b, double r )
    {
        const double len = jsHypot( b[0] - a[0], b[1] - a[1] );
        const int    n = std::max( 1, (int) std::ceil( len / CH ) );

        for( int i = 0; i < n; i++ )
        {
            out.push_back( Shape::Seg( { a[0] + ( b[0] - a[0] ) * i / n, a[1] + ( b[1] - a[1] ) * i / n },
                                       { a[0] + ( b[0] - a[0] ) * ( i + 1 ) / n, a[1] + ( b[1] - a[1] ) * ( i + 1 ) / n }, r ) );
        }
    };

    if( s.t == Shape::SEG )
    {
        cut( s.a, s.b, s.r );
    }
    else if( s.t == Shape::PATH )
    {
        for( size_t i = 0; i + 1 < s.pts.size(); i++ )
            cut( s.pts[i], s.pts[i + 1], s.r );
    }
    else
    {
        out.push_back( s );
    }
}

/// An exact fit beside a round or a straight obstacle.  `grow` carries the grid's margin, which covers a track that
/// bends round the obstacle between two grid points; a point that lies beyond the obstacle's flat side by the full
/// gap needs none.
bool exact( const Grid& G, const Shape& s, double grow, double px, double py )
{
    const double m = G.margin;

    if( !( m > 0 ) )
        return false;

    const double need = grow - m - 1e-6;

    if( s.t == Shape::CIRCLE )
        return std::fabs( px - s.x ) - s.r >= need || std::fabs( py - s.y ) - s.r >= need;

    if( s.t == Shape::SEG )
    {
        if( std::fabs( s.a[0] - s.b[0] ) < 1e-9 )
            return std::fabs( px - s.a[0] ) - s.r >= need;

        if( std::fabs( s.a[1] - s.b[1] ) < 1e-9 )
            return std::fabs( py - s.a[1] ) - s.r >= need;
    }

    return false;
}

void stampObstacle( const Grid& G, const RuleClass& c, const Obstacle& o, int sign, std::vector<U16>& t, std::vector<U16>& v )
{
    const double gt = growFor( G, c, o ), gv = growVia( G, c, o ), x = domainGap( G, c, o );
    const U8*    near_ = G.nearPad.empty() ? nullptr : &G.nearPad;

    for( int l : o.layers )
    {
        stamp( G, t[l], *o.shape, gt, sign, gt + x, near_ );
        stamp( G, v[l], *o.shape, gv, sign, gv + x, near_ );
    }
}

} // namespace

void stamp( const Grid& G, U16& map, const Shape& s, double grow, int sign )
{
    stamp( G, map, s, grow, sign, grow, nullptr );
}

void stamp( const Grid& G, U16& map, const Shape& s, double grow, int sign, double far_, const U8* near_ )
{
    std::vector<Shape> ps;
    pieces( s, ps );

    if( far_ > grow && near_ )   // a wider gap that holds only away from pads
    {
        for( const Shape& p : ps )
        {
            const Box b = bboxOf( p );
            const int x0 = std::max( 0.0, std::ceil( ( b[0] - far_ - G.ox ) / G.g ) ),
                      x1 = std::min( (double) G.W - 1, std::floor( ( b[2] + far_ - G.ox ) / G.g ) );
            const int y0 = std::max( 0.0, std::ceil( ( b[1] - far_ - G.oy ) / G.g ) ),
                      y1 = std::min( (double) G.H - 1, std::floor( ( b[3] + far_ - G.oy ) / G.g ) );

            for( int iy = y0; iy <= y1; iy++ )
            {
                const double y = G.oy + iy * G.g;
                int          row = iy * G.W + x0;

                for( int ix = x0; ix <= x1; ix++, row++ )
                {
                    const double x = G.ox + ix * G.g;
                    const double d = pointGap( p, x, y );

                    if( ( d <= grow && !exact( G, p, grow, x, y ) ) || ( d <= far_ && !( *near_ )[row] ) )
                        map[row] += sign;
                }
            }
        }

        return;
    }

    for( const Shape& p : ps )
    {
        const Box b = bboxOf( p );
        const int x0 = std::max( 0.0, std::ceil( ( b[0] - grow - G.ox ) / G.g ) ),
                  x1 = std::min( (double) G.W - 1, std::floor( ( b[2] + grow - G.ox ) / G.g ) );
        const int y0 = std::max( 0.0, std::ceil( ( b[1] - grow - G.oy ) / G.g ) ),
                  y1 = std::min( (double) G.H - 1, std::floor( ( b[3] + grow - G.oy ) / G.g ) );

        for( int iy = y0; iy <= y1; iy++ )
        {
            const double y = G.oy + iy * G.g;
            int          row = iy * G.W + x0;

            for( int ix = x0; ix <= x1; ix++, row++ )
            {
                const double x = G.ox + ix * G.g;

                if( pointGap( p, x, y ) <= grow && !exact( G, p, grow, x, y ) )
                    map[row] += sign;
            }
        }
    }
}

void fillPoly( const Grid& G, const std::vector<Pt>& pts, const std::function<void( int, int, int )>& span )
{
    double y0 = INF, y1 = -INF;

    for( const Pt& p : pts )
    {
        if( p[1] < y0 ) y0 = p[1];
        if( p[1] > y1 ) y1 = p[1];
    }

    const int iy0 = std::max( 0.0, std::ceil( ( y0 - G.oy ) / G.g ) ), iy1 = std::min( (double) G.H - 1, std::floor( ( y1 - G.oy ) / G.g ) );
    std::vector<double> xs;
    const size_t        n = pts.size();

    for( int iy = iy0; iy <= iy1; iy++ )
    {
        const double y = G.oy + iy * G.g + 1e-7;
        xs.clear();

        for( size_t i = 0, j = n - 1; i < n; j = i++ )
        {
            const double yi = pts[i][1], yj = pts[j][1];

            if( ( yi > y ) != ( yj > y ) )
                xs.push_back( pts[i][0] + ( y - yi ) * ( pts[j][0] - pts[i][0] ) / ( yj - yi ) );
        }

        std::sort( xs.begin(), xs.end() );

        for( size_t k = 0; k + 1 < xs.size(); k += 2 )
        {
            const int a = std::max( 0.0, std::ceil( ( xs[k] - G.ox ) / G.g ) ),
                      b = std::min( (double) G.W - 1, std::floor( ( xs[k + 1] - G.ox ) / G.g ) );

            if( a <= b )
                span( a, b, iy );
        }
    }
}

GridPick pickGrid( const std::vector<std::vector<double>>& pads, const Box& bounds, int nLayers, double forced )
{
    const double area = ( bounds[2] - bounds[0] ) * ( bounds[3] - bounds[1] );
    const double budget = 3.2e6 / std::max( 2, nLayers );
    const std::vector<double> cands = forced ? std::vector<double>{ forced }
                                             : std::vector<double>{ 0.1, 0.127, 0.125, 0.05, 0.2, 0.254, 0.25, 0.4, 0.5, 0.635, 1.27 };

    struct BEST
    {
        double g, ox, oy, score;
    };

    std::optional<BEST> best;

    for( double g : cands )
    {
        if( !forced && area / ( g * g ) > budget )
            continue;

        auto off = [&]( int axis, double& frac, double& offv )
        {
            std::unordered_map<double, double> hist;
            double top = 0, at = 0, sum = 0;

            for( const std::vector<double>& p : pads )
            {
                const double wt = p.size() > 2 ? p[2 + axis] : 1;
                sum += wt;
                const double r = std::fmod( jsRound( std::fmod( std::fmod( p[axis], g ) + g, g ) * 1000 ), jsRound( g * 1000 ) );
                double&      n = hist[r];
                n += wt;

                if( n > top )
                {
                    top = n;
                    at = r;
                }
            }

            frac = sum ? top / sum : 1;
            offv = at / 1000;
        };

        double fxFrac, fxOff, fyFrac, fyOff;
        off( 0, fxFrac, fxOff );
        off( 1, fyFrac, fyOff );
        const double score = ( fxFrac + fyFrac ) / 2 - g * 0.6;   // a finer grid is worth a few off-centre pads

        if( !best || score > best->score )
            best = BEST{ g, fxOff, fyOff, score };
    }

    if( !best )
    {
        const double g = std::sqrt( area / budget );
        best = BEST{ jsFixed( g, 3 ), 0, 0, 0 };
    }

    const double ox = bounds[0] - std::fmod( std::fmod( bounds[0] - best->ox, best->g ) + best->g, best->g ),
                 oy = bounds[1] - std::fmod( std::fmod( bounds[1] - best->oy, best->g ) + best->g, best->g );
    return { best->g, ox, oy };
}

double growFor( const Grid& G, const RuleClass& c, const Obstacle& o )
{
    return ( o.edge ? G.edgeClr : std::max( c.clr, o.clr ) ) + c.width / 2 + G.margin;
}

double growVia( const Grid& G, const RuleClass& c, const Obstacle& o )
{
    // 0.012: HOLE_SLACK in route.ts
    return ( o.edge ? G.edgeClr + c.viaD / 2
                    : std::max( std::max( c.clr, o.clr ) + c.viaD / 2, ( G.holeClr ? G.holeClr + 0.012 : 0 ) + c.viaDrill / 2 ) )
           + G.margin;
}

double domainGap( const Grid& G, const RuleClass& c, const Obstacle& o )
{
    if( c.kind.empty() || !G.kinds || !G.sep || o.pad || o.edge || o.net.empty() )
        return 0;

    const std::string k = G.kinds( o.net );

    if( k.empty() || k == c.kind )
        return 0;

    return std::max( 0.0, G.sep( c.kind, k ) - std::max( c.clr, o.clr ) );
}

void stampClass( const Grid& G, RuleClass& c, const Obstacle& o, int sign, bool fixed )
{
    stampObstacle( G, c, o, sign, c.full, c.vfull );

    if( fixed )
        stampObstacle( G, c, o, sign, c.fixed, c.vfixed );
}

RuleClassP buildClass( Grid& G, const std::string& key, double width, double clr, double viaD, double viaDrill,
                       const std::string& kind, bool open, bool feed )
{
    const size_t n = (size_t) G.W * G.H;
    RuleClassP   c = std::make_shared<RuleClass>();
    c->key = key; c->width = width; c->clr = clr; c->viaD = viaD; c->viaDrill = viaDrill; c->kind = kind; c->open = open;
    c->feed = feed;

    for( size_t l = 0; l < G.layers.size(); l++ )
    {
        U16 m( n, 0 );

        if( !G.outside.empty() )
        {
            for( size_t i = 0; i < n; i++ )
            {
                if( G.outside[i] )
                    m[i] = 1;
            }
        }

        const U8& k = G.keep[l];

        if( !k.empty() )
        {
            for( size_t i = 0; i < n; i++ )
            {
                if( k[i] )
                    m[i]++;
            }
        }

        if( !open && !G.quiet.empty() )
        {
            for( size_t i = 0; i < n; i++ )
            {
                if( G.quiet[i] )
                    m[i]++;
            }
        }

        if( !feed && !G.clear.empty() )
        {
            for( size_t i = 0; i < n; i++ )
            {
                if( G.clear[i] )
                    m[i]++;
            }
        }

        c->vfixed.push_back( m );
        c->fixed.push_back( std::move( m ) );
    }

    for( auto& [net, list] : G.obstacles )
    {
        for( const ObstacleP& o : list )
            stampObstacle( G, *c, *o, 1, c->fixed, c->vfixed );
    }

    for( size_t l = 0; l < G.layers.size(); l++ )
    {
        c->full.push_back( c->fixed[l] );
        c->vfull.push_back( c->vfixed[l] );
    }

    G.classes.set( key, c );
    return c;
}

bool viaFits( const Grid& G, const std::vector<U16>& vmaps, int gi )
{
    if( G.noVia[gi] )
        return false;

    for( size_t l = 0; l < vmaps.size(); l++ )
    {
        if( vmaps[l][gi] )
            return false;
    }

    return true;
}

} // namespace AR
} // namespace ANALYSIS
