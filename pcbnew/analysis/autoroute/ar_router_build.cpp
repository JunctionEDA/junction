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

// router/route.ts, lines 272 to 822: the board as the router sees it (obstacles, the grid, rule areas, clusters, what
// to connect), the fan-out before routing, and the rule classes.

#include "ar_router.h"
#include "../constraint_model.h"

#include "../bga_fanout.h"   // JsNumber
#include "ar_names.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

// A supply net by its name: ground, a rail voltage, or one of the usual rail names.
// An inner layer that pours cover this much of is a plane: it takes no tracks, only the vias of its own nets.  A pad
// of a plane's net under it counts as this far from the plane (a stub and a via), so it drops in rather than run to
// a far pad of the net.
const double PLANE_COVER = 0.5, PLANE_HOP_MM = 1.5;
// What a mm of track on an inner plane layer counts against one on an outer layer (1.3 and 3 tried 2026-11-17:
// Ember +1.3, Cyberboard +0.2, but Ledify -10, so off).
const double PLANE_COST = 1;
const double FAN_ROWS_MM[3] = { 0.8, 1.5, 2.2 };
const double FAN_FAR_MM = 4;
// The spreading fan (ours, not Copper's) is off unless a run asks: { spread: 1.5 }.
const double SPREAD = 0;
// How far (mm, pad to pad on a shared net) a small part may stand from a chip and still count as part of its cluster.
const double GROUP_REACH = 5;
// A via costs this many times what the reference boards' routing says it does (4.66 mm of track): people asked for
// fewer vias than those boards use, but at four times a signal ran 80 mm round the board to save two.
const double VIA_PRICE = 2.5;
// The rim of the board: how far in from the edge it reaches.
const double RIM_MM = 1.3;

std::string key3( const Pt& p )
{
    return jsToFixed( p[0], 3 ) + "," + jsToFixed( p[1], 3 );
}

std::string key3( double x, double y )
{
    return jsToFixed( x, 3 ) + "," + jsToFixed( y, 3 );
}

/// The direction a pad's long side runs in, on the board.
Pt padAxis( const MPad& pad )
{
    const double r = pad.rot * M_PI / 180, c = jsCos( r ), s = jsSin( r );
    const double lx = pad.w >= pad.h ? 1 : 0, ly = pad.w >= pad.h ? 0 : 1;
    return { lx * c + ly * s, -lx * s + ly * c };
}

bool pointInPolyPts( const std::vector<Pt>& pts, const Pt& p )
{
    return pointInPoly( pts, p[0], p[1] );
}

std::vector<int> layerIndexes( const std::vector<std::string>& names, const std::vector<std::string>& copper )
{
    std::vector<int> out;

    for( const std::string& l : names )
    {
        auto it = std::find( copper.begin(), copper.end(), l );

        if( it != copper.end() )
            out.push_back( (int) ( it - copper.begin() ) );
    }

    return out;
}

bool has( const std::vector<int>& v, int x )
{
    return std::find( v.begin(), v.end(), x ) != v.end();
}

/// r.replace(/\.[^.]*$/, ""): a pad's name without its number.
std::string partOfName( const std::string& r )
{
    const size_t dot = r.rfind( '.' );
    return dot == std::string::npos ? r : r.substr( 0, dot );
}

double polyArea( const std::vector<Pt>& pts )
{
    double t = 0;

    for( size_t i = 0; i < pts.size(); i++ )
    {
        const Pt& p = pts[i];
        const Pt& q = pts[( i + 1 ) % pts.size()];
        t += p[0] * q[1] - q[0] * p[1];
    }

    return std::fabs( t ) / 2;
}

/// The distance from a point to the nearest edge of a set of outlines.
double edgeGap( const std::vector<std::vector<Pt>>& polys, const Pt& p )
{
    double d = INF;

    for( const std::vector<Pt>& pts : polys )
    {
        for( size_t i = 0; i < pts.size(); i++ )
        {
            const Pt&    a0 = pts[i];
            const Pt&    b0 = pts[( i + 1 ) % pts.size()];
            const double dx = b0[0] - a0[0], dy = b0[1] - a0[1], L = dx * dx + dy * dy;
            const double t = L ? std::max( 0.0, std::min( 1.0, ( ( p[0] - a0[0] ) * dx + ( p[1] - a0[1] ) * dy ) / L ) ) : 0;
            d = std::min( d, jsHypot( p[0] - a0[0] - t * dx, p[1] - a0[1] - t * dy ) );
        }
    }

    return d;
}

/// Inside an odd number of the outlines (a zone's outline may carry holes as further polygons).
bool inPolys( const std::vector<std::vector<Pt>>& polys, const Pt& p )
{
    int n = 0;

    for( const std::vector<Pt>& pts : polys )
    {
        if( pointInPolyPts( pts, p ) )
            n++;
    }

    return n % 2 == 1;
}

struct ZONE
{
    std::string                  net;
    std::vector<int>             layers;
    std::vector<std::vector<Pt>> polys;
    double                       clr = 0, minW = 0.25, gap = 0.5, bw = 0.5;
    int                          conn = 1;
};

} // namespace

Router::Router( const MDoc& aDoc, const RouteOptions& aOpts ) : m( aDoc ), s( aDoc.settings ), opts( aOpts )
{
    // the weights were fitted to how people route; a via is then charged four times over, because a board with few
    // layer changes is what is asked for: a track goes round on its own layer for up to ~19 mm before it changes layer
    W = TrainedWeights();
    W.via = W.via * VIA_PRICE;

    if( opts.wLength ) W.length = *opts.wLength;
    if( opts.wVia ) W.via = *opts.wVia;
    if( opts.wBend45 ) W.bend45 = *opts.wBend45;
    if( opts.wBend90 ) W.bend90 = *opts.wBend90;
    if( opts.wWrongDir ) W.wrongDir = *opts.wWrongDir;
    if( opts.wViaLevel ) W.viaLevel = *opts.wViaLevel;
    if( opts.wExtraLevels ) W.extraLevels = *opts.wExtraLevels;
    if( opts.wMitre ) W.mitre = *opts.wMitre;

    allowVias = opts.allowVias;
    build();
}

/// Everything on the board a new track must keep clear of: copper by net, unplated holes, text on copper and the board edge.
JsMap<std::string, std::vector<ObstacleP>> Router::collectObstacles()
{
    const MNetlist&                 nl = m.netlist;
    const std::vector<std::string>& copper = m.copper;
    const int                       L = (int) copper.size();
    std::vector<int>                all;

    for( int i = 0; i < L; i++ )
        all.push_back( i );

    JsMap<std::string, std::vector<ObstacleP>> obstacles;

    auto push = [&]( Obstacle o ) { obstacles.at( o.net ).push_back( std::make_shared<Obstacle>( std::move( o ) ) ); };

    for( const MCond& c : nl.conductors )
    {
        if( c.kind == MCond::ZONE )
            continue;

        const std::vector<int> layers = layerIndexes( c.layers, copper );

        if( layers.empty() )
            continue;

        // a via's drilled hole needs the hole clearance from other nets' copper, which beats the copper clearance
        // when the ring is thin
        const double hole = c.kind == MCond::VIA && s.hasHoleClearance && s.holeClearance && c.size && c.drill
                                    ? s.holeClearance + HOLE_SLACK - ( c.size - c.drill ) / 2
                                    : 0;
        Obstacle o;
        o.net = c.net; o.layers = layers; o.shape = c.shape; o.clr = std::max( s.netClearance( c.net ), hole );
        o.pad = c.kind == MCond::PAD;

        if( L > 1 && (int) layers.size() == L && ( c.kind == MCond::PAD || c.kind == MCond::VIA ) )
            o.thru = Pt{ c.anchors[0][0], c.anchors[0][1] };

        push( std::move( o ) );
    }

    for( const MItem& it : m.items )
    {
        if( it.kind != MItem::FOOTPRINT )
            continue;

        for( const MPad& p : it.pads )
        {
            if( p.type != "np_thru_hole" )
                continue;

            const std::vector<double>& nums = p.drill;
            const double w = !nums.empty() ? nums[0] : p.w, h = nums.size() > 1 ? nums[1] : !nums.empty() ? nums[0] : p.h;
            Obstacle     o;
            o.layers = all; o.shape = roundPadShape( p.x, p.y, w, h, p.rot );
            o.clr = std::max( s.clearance, s.hasHoleClearance ? s.holeClearance : 0.25 );   // Board Setup > Constraints: hole clearance
            push( std::move( o ) );
        }
    }

    // text on a copper layer is copper with no net: kept clear of by its box, at the board's clearance
    for( const MText& t : m.copperText )
    {
        const int li = (int) ( std::find( copper.begin(), copper.end(), t.layer ) - copper.begin() );

        if( li >= L )
            continue;

        const Box& b = t.box;
        Obstacle   o;
        o.layers = { li };
        o.shape = mk( Shape::Poly( { { b[0], b[1] }, { b[2], b[1] }, { b[2], b[3] }, { b[0], b[3] } }, true ) );
        o.clr = s.clearance;
        push( std::move( o ) );
    }

    // graphic shapes on a copper layer are copper too: of their net when they have one, else of none (net ties' excepted)
    for( const MCopperShape& g : m.copperShapes )
    {
        const int li = (int) ( std::find( copper.begin(), copper.end(), g.layer ) - copper.begin() );

        for( const std::vector<Pt>& pts : g.polys )
        {
            Obstacle o;
            o.net = g.net;
            o.layers = { li };
            o.shape = mk( Shape::Poly( pts, true ) );
            o.clr = !g.net.empty() ? s.netClearance( g.net ) : s.clearance;
            push( std::move( o ) );
        }
    }

    for( const ShapeP& e : m.edgeShapes )
    {
        Obstacle o;
        o.layers = all; o.shape = e; o.clr = 0; o.edge = true;
        push( std::move( o ) );
    }

    for( const ObstacleP& o : escapeObs )   // the fan-out laid before routing stays copper of its net
        obstacles.at( o->net ).push_back( o );

    for( const ObstacleP& o : spokeObs )    // thermal spokes kept free (build)
        obstacles.at( o->net ).push_back( o );

    // Fan-out lanes.  Each pin of a fine-pitch chip (QFN, QFP, 0.5 mm pitch and finer) keeps a short straight lane
    // out from the end of its pad that only its own net may use: a neighbour's track may not jog across in front of
    // it, so every pin can still get out, as a person fans a chip out before routing anything else.
    if( !opts.fanoutLanesOff )
    {
        const double lane = opts.fanoutLanes ? *opts.fanoutLanes : 0.25;
        JsMap<const MItem*, std::vector<const MCond*>> byPart;

        for( const MCond& c : nl.conductors )
        {
            if( c.kind == MCond::PAD && c.pad && c.pad->type == "smd" && c.item )
                byPart.at( c.item ).push_back( &c );
        }

        // Fan-out with vias, the way a dense chip is escaped by hand: a pin whose net goes far keeps a longer lane
        // with room for a via at its end, in three staggered rows, so neighbours cannot box it in before it has
        // changed layer.  A lane that would run into another net's pad stays the short one.
        // Off by default: reserved via spots that nothing lays yet only block (Cyberboard 122 -> 110 routed).
        const bool   fan = opts.fanoutVias && copper.size() > 1;
        const double viaR = ( s.viaDiameter ? s.viaDiameter : 0.5 ) / 2;

        struct APAD
        {
            double       x, y, r;
            std::string  net;
            const MItem* item;
        };

        JsMap<std::string, std::vector<Pt>> padsOf;
        std::vector<APAD>                   allPads;

        if( fan )
        {
            for( const MCond& c : nl.conductors )
            {
                if( c.kind == MCond::PAD && c.pad )
                {
                    allPads.push_back( { c.pad->x, c.pad->y, std::max( c.pad->w, c.pad->h ) / 2, c.net, c.item } );

                    if( !c.net.empty() )
                        padsOf.at( c.net ).push_back( { c.pad->x, c.pad->y } );
                }
            }
        }

        std::set<std::string> zoned;

        if( fan )
        {
            for( const MItem& it : m.items )
            {
                if( it.kind == MItem::ZONE && !it.zone.teardrop && !it.zone.net.empty() )
                    zoned.insert( it.zone.net );
            }
        }

        for( auto& [part, cs] : byPart )
        {
            double pitch = INF;

            if( fan && cs.size() >= 8 )
            {
                for( size_t i = 1; i < cs.size(); i++ )
                {
                    const double d = jsHypot( cs[i]->pad->x - cs[i - 1]->pad->x, cs[i]->pad->y - cs[i - 1]->pad->y );
                    pitch = std::min( pitch, d ? d : INF );
                }
            }

            if( cs.size() < 8 )
                continue;

            double cx = 0, cy = 0;

            for( const MCond* c : cs )
            {
                cx = cx + c->pad->x;
                cy = cy + c->pad->y;
            }

            cx = cx / cs.size();
            cy = cy / cs.size();

            for( const MCond* c : cs )
            {
                const MPad& p = *c->pad;

                if( c->net.empty() || std::min( p.w, p.h ) > 0.35 || std::max( p.w, p.h ) < 1.2 * std::min( p.w, p.h ) )
                    continue;

                const Pt     ax = padAxis( p );
                const double sg = ax[0] * ( p.x - cx ) + ax[1] * ( p.y - cy ) >= 0 ? 1 : -1;
                const double half = std::max( p.w, p.h ) / 2;

                if( jsHypot( p.x - cx, p.y - cy ) < half )
                    continue;   // a pin in the middle

                const std::vector<int> layers = layerIndexes( c->layers, copper );

                if( layers.empty() )
                    continue;

                const Pt a{ p.x + sg * ax[0] * half, p.y + sg * ax[1] * half }, b{ a[0] + sg * ax[0] * lane, a[1] + sg * ax[1] * lane };
                bool     far_ = false;

                if( fan && pitch <= 0.65 && !isSupply( c->net ) && !zoned.count( c->net ) )
                {
                    if( const std::vector<Pt>* qs = padsOf.get( c->net ) )
                    {
                        for( const Pt& q : *qs )
                        {
                            if( jsHypot( q[0] - p.x, q[1] - p.y ) > FAN_FAR_MM )
                            {
                                far_ = true;
                                break;
                            }
                        }
                    }
                }

                if( far_ )
                {
                    const double k = jsRound( ( -( p.x - cx ) * ax[1] + ( p.y - cy ) * ax[0] ) / pitch );
                    const double depth = FAN_ROWS_MM[(int) std::fmod( std::fmod( k, 3 ) + 3, 3 )];
                    const Pt     e{ a[0] + sg * ax[0] * depth, a[1] + sg * ax[1] * depth };
                    const double dx = e[0] - a[0], dy = e[1] - a[1], dd = dx * dx + dy * dy;
                    bool         hit = false;

                    for( const APAD& q : allPads )
                    {
                        if( q.net == c->net || q.item == c->item )
                            continue;

                        const double t = std::max( 0.0, std::min( 1.0, ( ( q.x - a[0] ) * dx + ( q.y - a[1] ) * dy ) / dd ) );
                        const double farD = jsHypot( q.x - e[0], q.y - e[1] );

                        if( jsHypot( q.x - a[0] - t * dx, q.y - a[1] - t * dy ) < q.r + 0.25 || farD < q.r + viaR + 0.25 )
                        {
                            hit = true;
                            break;
                        }
                    }

                    if( !hit )
                    {
                        Obstacle o1;
                        o1.net = c->net; o1.layers = layers; o1.shape = mk( Shape::Seg( a, e, 0.05 ) ); o1.clr = s.netClearance( c->net );
                        push( std::move( o1 ) );
                        Obstacle o2;
                        o2.net = c->net; o2.layers = all; o2.shape = mk( Shape::Circle( e[0], e[1], viaR ) ); o2.clr = s.netClearance( c->net );
                        push( std::move( o2 ) );
                        fanned++;
                        continue;
                    }
                }

                Obstacle o;
                o.net = c->net; o.layers = layers; o.shape = mk( Shape::Seg( a, b, 0.05 ) ); o.clr = s.netClearance( c->net );
                push( std::move( o ) );
            }
        }
    }

    return obstacles;
}

std::optional<CellBox> Router::cellBox( const Box& b ) const
{
    const int x0 = std::max( 0.0, std::ceil( ( std::min( b[0], b[2] ) - G.ox ) / G.g ) ),
              x1 = std::min( (double) G.W - 1, std::floor( ( std::max( b[0], b[2] ) - G.ox ) / G.g ) );
    const int y0 = std::max( 0.0, std::ceil( ( std::min( b[1], b[3] ) - G.oy ) / G.g ) ),
              y1 = std::min( (double) G.H - 1, std::floor( ( std::max( b[1], b[3] ) - G.oy ) / G.g ) );

    if( x0 <= x1 && y0 <= y1 )
        return CellBox{ x0, y0, x1, y1 };

    return std::nullopt;
}

// ------------------------------------------------------------------ board -> grid
void Router::build()
{
    const MNetlist&                 nl = m.netlist;
    const std::vector<std::string>& copper = m.copper;
    const int                       L = (int) copper.size();
    std::vector<int>                all;

    for( int i = 0; i < L; i++ )
        all.push_back( i );

    JsMap<std::string, std::vector<ObstacleP>> obstacles = collectObstacles();
    std::vector<std::vector<double>>           pads;
    double bx0 = INF, by0 = INF, bx1 = -INF, by1 = -INF;
    std::vector<std::array<double, 2>> hv( L, { 0, 0 } );
    std::vector<ShapeP>                smd, chip;
    // the pads of two and three pad parts (chip resistors and capacitors, small diodes and transistors): the ones a
    // via can stand on end
    std::set<std::string> chipPads;

    for( const MItem& it : m.items )
    {
        if( it.kind == MItem::FOOTPRINT && it.pads.size() <= 3 )
        {
            for( const MPad& p : it.pads )
                chipPads.insert( key3( p.x, p.y ) );
        }
    }

    for( const MCond& c : nl.conductors )
    {
        if( c.kind == MCond::ZONE )
            continue;

        const std::vector<int> layers = layerIndexes( c.layers, copper );

        if( layers.empty() )
            continue;

        if( c.bbox[0] < bx0 ) bx0 = c.bbox[0];
        if( c.bbox[1] < by0 ) by0 = c.bbox[1];
        if( c.bbox[2] > bx1 ) bx1 = c.bbox[2];
        if( c.bbox[3] > by1 ) by1 = c.bbox[3];

        if( c.kind == MCond::PAD )
        {
            const double fine = c.pad->type == "smd" && std::min( c.pad->w, c.pad->h ) <= 0.35 ? 25 : 1;
            const Pt     ax = padAxis( *c.pad );
            const bool   along = std::fabs( ax[0] ) > 0.7;
            pads.push_back( { c.pad->x, c.pad->y, fine > 1 && along ? 0.2 : fine, fine > 1 && !along ? 0.2 : fine } );

            if( (int) layers.size() < L || L == 1 )
            {
                smd.push_back( c.shape );

                if( chipPads.count( key3( c.pad->x, c.pad->y ) ) )
                    chip.push_back( c.shape );
            }
        }

        if( c.kind == MCond::SEGMENT )
        {
            const Pt&    a = c.anchors[0];
            const Pt&    b = c.anchors[1];
            const double dx = std::fabs( b[0] - a[0] ), dy = std::fabs( b[1] - a[1] );

            if( dy < dx * 0.2 )
                hv[layers[0]][0] += dx;
            else if( dx < dy * 0.2 )
                hv[layers[0]][1] += dy;
        }
    }

    const std::vector<Pt>* outline = m.hasOutline ? &m.outline : nullptr;
    Box                    bounds;

    if( outline )
    {
        double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

        for( const Pt& p : *outline )
        {
            x0 = std::min( x0, p[0] ); y0 = std::min( y0, p[1] ); x1 = std::max( x1, p[0] ); y1 = std::max( y1, p[1] );
        }

        bounds = { x0, y0, x1, y1 };
    }
    else if( bx0 < bx1 )
    {
        bounds = { bx0 - 5, by0 - 5, bx1 + 5, by1 + 5 };
    }
    else
    {
        bounds = { 0, 0, 10, 10 };
    }

    const GridPick pg = pickGrid( pads, bounds, L, opts.pitch );
    const int      W_ = (int) std::floor( ( bounds[2] - pg.ox ) / pg.g ) + 2, H_ = (int) std::floor( ( bounds[3] - pg.oy ) / pg.g ) + 2;
    const size_t   WH = (size_t) W_ * H_;
    const bool     allow = !opts.layers.empty();
    std::vector<uint8_t> routable;

    for( const std::string& name : copper )
    {
        if( allow )
        {
            routable.push_back( std::find( opts.layers.begin(), opts.layers.end(), name ) != opts.layers.end() );
        }
        else
        {
            const std::string* t = m.layerType.get( name );
            routable.push_back( ( t ? *t : std::string( "signal" ) ) != "power" );

            if( !routable.back() )
                heldLayers.push_back( name );
        }
    }

    if( std::none_of( routable.begin(), routable.end(), []( uint8_t r ) { return r != 0; } ) )
    {
        std::fill( routable.begin(), routable.end(), 1 );
        heldLayers.clear();
    }

    const double rmin = s.clearance + s.trackWidth / 2;
    G.g = pg.g; G.ox = pg.ox; G.oy = pg.oy; G.W = W_; G.H = H_; G.layers = copper; G.routable = routable;
    G.noVia.assign( WH, 0 ); G.thru.assign( WH, 0 ); G.outside.clear(); G.keep.assign( L, U8() );
    G.edgeClr = std::max( s.edgeClearance, 0.0 ); G.holeClr = std::max( s.hasHoleClearance ? s.holeClearance : 0.0, 0.0 );
    G.margin = pg.g * pg.g / ( 4 * std::max( rmin, 0.05 ) ) + 0.002; G.obstacles = std::move( obstacles ); G.weights = W;

    if( outline )
    {
        G.outside.assign( WH, 1 );
        fillPoly( G, *outline, [&]( int x0, int x1, int iy ) { std::fill( G.outside.begin() + iy * W_ + x0, G.outside.begin() + iy * W_ + x1 + 1, 0 ); } );
    }

    // The rim: cells within a header pitch of the board edge.  A track may reach a pad there, but a long run along
    // the edge (out past a pin row and down the side of the board) is priced so that a way through the board wins.
    {
        const int r = std::max( 1.0, jsRound( RIM_MM / pg.g ) );
        rim.assign( WH, 0 );

        auto off = [&]( int ix, int iy )
        {
            return ix < 0 || iy < 0 || ix >= W_ || iy >= H_ || ( !G.outside.empty() ? G.outside[iy * W_ + ix] == 1 : false );
        };

        std::vector<int> front;

        for( int iy = 0; iy < H_; iy++ )
        {
            for( int ix = 0; ix < W_; ix++ )
            {
                if( off( ix, iy ) )
                    continue;

                if( off( ix - 1, iy ) || off( ix + 1, iy ) || off( ix, iy - 1 ) || off( ix, iy + 1 ) )
                {
                    rim[iy * W_ + ix] = 1;
                    front.push_back( iy * W_ + ix );
                }
            }
        }

        static const int D4[4][2] = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } };

        for( int d = 1; d < r && !front.empty(); d++ )
        {
            std::vector<int> next;

            for( int i : front )
            {
                const int ix = i % W_, iy = ( i - ix ) / W_;

                for( const auto& dd : D4 )
                {
                    const int x = ix + dd[0], y = iy + dd[1];

                    if( off( x, y ) )
                        continue;

                    const int j = y * W_ + x;

                    if( !rim[j] )
                    {
                        rim[j] = 1;
                        next.push_back( j );
                    }
                }
            }

            front = next;
        }
    }

    for( const ShapeP& sh : smd )
        stamp( G, G.noVia, *sh, 0, 1 );

    // no via in or against a small part's solder pad: the hole drains the solder and stands the part on end (a centre
    // just outside the pad's corner still puts the hole in it), so via centres keep a drill radius off those pads
    for( const ShapeP& sh : chip )
        stamp( G, G.noVia, *sh, 0.15, 1 );

    // rule areas
    auto zoneLayers = [&]( const MZone& z )
    {
        std::vector<int> out;

        for( const std::string& nm : z.layers )
        {
            if( nm == "*.Cu" )
            {
                for( int i : all )
                {
                    if( !has( out, i ) )
                        out.push_back( i );
                }
            }
            else if( nm == "F&B.Cu" )   // the two outer layers only, as KiCad reads it
            {
                for( int i : { 0, (int) copper.size() - 1 } )
                {
                    if( !has( out, i ) )
                        out.push_back( i );
                }
            }
            else
            {
                auto it = std::find( copper.begin(), copper.end(), nm );

                if( it != copper.end() && !has( out, (int) ( it - copper.begin() ) ) )
                    out.push_back( (int) ( it - copper.begin() ) );
            }
        }

        return out;
    };

    // A zone's outline may carry holes as further polygons: inside means inside an odd number of them.
    std::vector<ZONE> zones;

    auto cellsIn = [&]( const std::vector<std::vector<Pt>>& polys )
    {
        U8 t( WH, 0 );

        for( const std::vector<Pt>& pts : polys )
        {
            fillPoly( G, pts, [&]( int x0, int x1, int iy )
                      {
                          for( int i = iy * W_ + x0; i <= iy * W_ + x1; i++ )
                              t[i] ^= 1;
                      } );
        }

        return t;
    };

    double maxTrack = s.trackWidth, maxVia = s.viaDiameter;

    for( const MNetclass& c : s.netclasses )
    {
        maxTrack = std::max( maxTrack, c.hasTrack ? c.track_width : 0.0 );
        maxVia = std::max( maxVia, c.hasViaD ? c.via_diameter : 0.0 );
    }

    auto band = [&]( const std::vector<std::vector<Pt>>& polys, const U8& inside, double r )
    {
        U8 t = inside;

        if( !( r > 0 ) )
            return t;

        for( const std::vector<Pt>& pts : polys )
        {
            double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

            for( const Pt& p : pts )
            {
                x0 = std::min( x0, p[0] ); y0 = std::min( y0, p[1] ); x1 = std::max( x1, p[0] ); y1 = std::max( y1, p[1] );
            }

            const int ix0 = std::max( 0.0, std::floor( ( x0 - r - G.ox ) / G.g ) ), ix1 = std::min( (double) W_ - 1, std::ceil( ( x1 + r - G.ox ) / G.g ) ),
                      iy0 = std::max( 0.0, std::floor( ( y0 - r - G.oy ) / G.g ) ), iy1 = std::min( (double) H_ - 1, std::ceil( ( y1 + r - G.oy ) / G.g ) );

            for( int iy = iy0; iy <= iy1; iy++ )
            {
                for( int ix = ix0; ix <= ix1; ix++ )
                {
                    const int i = iy * W_ + ix;

                    if( t[i] )
                        continue;

                    const double x = G.ox + ix * G.g, y = G.oy + iy * G.g;

                    for( size_t k = 0, j = pts.size() - 1; k < pts.size(); j = k++ )
                    {
                        const Pt&    a = pts[j];
                        const Pt&    b = pts[k];
                        const double dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
                        const double u = l2 ? std::max( 0.0, std::min( 1.0, ( ( x - a[0] ) * dx + ( y - a[1] ) * dy ) / l2 ) ) : 0;

                        if( jsHypot( x - a[0] - u * dx, y - a[1] - u * dy ) < r - 1e-6 )
                        {
                            t[i] = 1;
                            break;
                        }
                    }
                }
            }
        }

        return t;
    };

    auto polysOf = [&]( const MZone& z )
    {
        std::vector<std::vector<Pt>> polys;

        for( const std::vector<Pt>& pts : z.polygons )
        {
            if( pts.size() >= 3 )
                polys.push_back( pts );
        }

        return polys;
    };

    auto keepMap = [&]( int l ) -> U8&
    {
        if( G.keep[l].empty() )
            G.keep[l].assign( WH, 0 );

        return G.keep[l];
    };

    for( const MItem& it : m.items )
    {
        // a teardrop is part of the tracks it widens: KiCad lays it again for the new tracks before it fills (no pour)
        if( it.kind != MItem::ZONE || it.zone.teardrop )
            continue;

        const MZone&                       n = it.zone;
        const std::vector<std::vector<Pt>> polys = polysOf( n );

        if( polys.empty() )
            continue;

        const std::vector<int> layers = zoneLayers( n );

        if( n.keepout )
        {
            if( n.noPour )
            {
                const U8 t = cellsIn( polys );

                if( G.noPour.empty() )
                    G.noPour.assign( WH, 0 );

                for( size_t i = 0; i < t.size(); i++ )
                {
                    if( t[i] )
                        G.noPour[i] = 1;
                }
            }

            if( !n.noTracks && !n.noVias )
                continue;

            const U8 t = cellsIn( polys );
            // a track or via whose centre sits on the area's edge still reaches into it by its half width (the DRC's
            // DRC_TEST_PROVIDER_DISALLOW): the band within the widest half width of the edge is kept out too
            const U8 tt = band( polys, t, maxTrack / 2 ), tv = band( polys, t, maxVia / 2 );

            if( n.noTracks )
            {
                for( int l : layers )
                {
                    U8& mk_ = keepMap( l );

                    for( size_t i = 0; i < tt.size(); i++ )
                    {
                        if( tt[i] )
                            mk_[i] = 1;
                    }
                }
            }

            if( n.noVias )
            {
                for( size_t i = 0; i < tv.size(); i++ )
                {
                    if( tv[i] )
                        G.noVia[i]++;
                }
            }
        }
        else if( !layers.empty() )
        {
            ZONE z;
            z.net = n.net; z.layers = layers; z.polys = polys;
            z.clr = n.hasConnectClearance ? n.connectClearance : 0;
            z.minW = n.hasMinThickness ? n.minThickness : 0.25;
            z.gap = n.thermalGap;
            z.bw = n.thermalSpokeWidth;
            z.conn = n.padConnection;
            zones.push_back( std::move( z ) );
        }
    }

    // ours: shapes on a keep-out layer (canvas/keepout-layer.ts) keep tracks, vias and pours out like such a rule area
    for( const MKeepoutShape& k : m.keepoutShapes )
    {
        const std::vector<std::vector<Pt>> polys{ k.pts };
        const U8                           t = cellsIn( polys );

        if( G.noPour.empty() )
            G.noPour.assign( WH, 0 );

        for( size_t i = 0; i < t.size(); i++ )
        {
            if( t[i] )
                G.noPour[i] = 1;
        }

        const U8 tt = band( polys, t, maxTrack / 2 ), tv = band( polys, t, maxVia / 2 );

        for( const std::string& nm : k.layers )
        {
            auto it = std::find( copper.begin(), copper.end(), nm );

            if( it == copper.end() )
                continue;

            U8& mk_ = keepMap( (int) ( it - copper.begin() ) );

            for( size_t i = 0; i < tt.size(); i++ )
            {
                if( tt[i] )
                    mk_[i] = 1;
            }
        }

        for( size_t i = 0; i < tv.size(); i++ )
        {
            if( tv[i] )
                G.noVia[i]++;
        }
    }

    // a via's hole keeps the board's hole-to-hole distance from every drilled pad hole, of any net
    // (DRC_TEST_PROVIDER_HOLE_TO_HOLE): no via in or right beside a through-hole pad
    {
        double maxDrill = s.viaDrill;

        for( const MNetclass& c : s.netclasses )
            maxDrill = std::max( maxDrill, c.hasViaDrill ? c.via_drill : 0.0 );

        maxViaDrill = maxDrill;
        // vias keep it from each other only where the board's DRC counts hole_to_hole as an error (KiCad's default);
        // a board that lowers it to a warning (Ember) gets no hard spacing: it cost open pins round crowded chips
        holeGap = s.holeToHoleIsError ? s.minHoleToHole : 0;

        for( const MItem& it : m.items )
        {
            if( it.kind != MItem::FOOTPRINT )
                continue;

            for( const MPad& p : it.pads )
            {
                if( p.drill.empty() || !( p.drill[0] > 0 ) )
                    continue;

                const double R = *std::max_element( p.drill.begin(), p.drill.end() ) / 2 + s.minHoleToHole + maxDrill / 2;
                const int    x0 = (int) std::max( 0.0, std::floor( ( p.x - R - G.ox ) / G.g ) );
                const int    x1 = (int) std::min( W_ - 1.0, std::ceil( ( p.x + R - G.ox ) / G.g ) );
                const int    y0 = (int) std::max( 0.0, std::floor( ( p.y - R - G.oy ) / G.g ) );
                const int    y1 = (int) std::min( H_ - 1.0, std::ceil( ( p.y + R - G.oy ) / G.g ) );

                for( int iy = y0; iy <= y1; iy++ )
                {
                    for( int ix = x0; ix <= x1; ix++ )
                    {
                        if( jsHypot( G.ox + ix * G.g - p.x, G.oy + iy * G.g - p.y ) < R )
                            G.noVia[iy * W_ + ix]++;
                    }
                }
            }
        }
    }

    for( const KeepoutSpec& ko : opts.keepouts )
    {
        const std::optional<CellBox> b = cellBox( ko.box );

        if( !b )
            continue;

        const std::vector<int> ls = !ko.layers.empty() ? layerIndexes( ko.layers, copper ) : all;

        for( int l : ls )
        {
            U8& mk_ = keepMap( l );

            for( int iy = ( *b )[1]; iy <= ( *b )[3]; iy++ )
                std::fill( mk_.begin() + iy * W_ + ( *b )[0], mk_.begin() + iy * W_ + ( *b )[2] + 1, 1 );
        }

        for( int iy = ( *b )[1]; iy <= ( *b )[3]; iy++ )
        {
            for( int ix = ( *b )[0]; ix <= ( *b )[2]; ix++ )
                G.noVia[iy * W_ + ix]++;
        }
    }

    auto quietMap = [&]() -> U8&
    {
        if( G.quiet.empty() )
            G.quiet.assign( WH, 0 );

        return G.quiet;
    };

    auto fillBox = [&]( U8& q, const CellBox& cb )
    {
        for( int iy = cb[1]; iy <= cb[3]; iy++ )
            std::fill( q.begin() + iy * W_ + cb[0], q.begin() + iy * W_ + cb[2] + 1, 1 );
    };

    // Under a crystal nothing runs but the crystal's own nets (and ground): its two nodes are the most sensitive on a
    // digital board.  The area is the part's courtyard, on every layer.
    for( const MItem& it : m.items )
    {
        if( it.kind != MItem::FOOTPRINT )
            continue;

        const std::string&       ref = it.ref;
        const std::vector<MPad>& ps = it.pads;

        if( !( Rx( ref, R"(^(Y|XTAL)\d)" ) || Rx( it.lib + " " + it.value, "crystal|xtal|resonator" ) ) || ps.size() < 2 || ps.size() > 6 )
            continue;

        bool module = false;   // an oscillator module is not a bare crystal

        for( const MPad& p : ps )
        {
            if( Rx( p.net, R"(^\/?(\+|VCC|VDD|VBUS|VBAT|VIN)|\dV\d?$)" ) )
                module = true;
        }

        if( module )
            continue;

        Box b{ INF, INF, -INF, -INF };

        for( const std::vector<Pt>& loop : it.courtyard )
        {
            for( const Pt& q : loop )
                b = { std::min( b[0], q[0] ), std::min( b[1], q[1] ), std::max( b[2], q[0] ), std::max( b[3], q[1] ) };
        }

        if( b[0] > b[2] )
        {
            for( const MPad& p : ps )
                b = { std::min( b[0], p.x - 0.6 ), std::min( b[1], p.y - 0.6 ), std::max( b[2], p.x + 0.6 ), std::max( b[3], p.y + 0.6 ) };
        }

        b = { b[0] - 0.1, b[1] - 0.1, b[2] + 0.1, b[3] + 0.1 };   // a track must not even touch the area
        const std::optional<CellBox> cb = cellBox( b );

        if( !cb )
            continue;

        fillBox( quietMap(), *cb );

        for( const MPad& p : ps )
        {
            if( !p.net.empty() )
                xtalNets.insert( p.net );
        }
    }

    // An antenna's clear area takes nothing but the antenna's own feed: the keep-out round it lets tracks in so that
    // the feed can reach the pad, and every other net would otherwise take the short cut through it.
    for( const MItem& it : m.items )
    {
        if( it.kind != MItem::FOOTPRINT )
            continue;

        const std::string& ref = it.ref;
        const std::string  what = it.lib + " " + it.value;

        if( !( Rx( ref, R"(^(AE|ANT)\d)" ) || Rx( what, "antenna" ) ) || Rx( what, R"(u\.?fl|sma|ipex|mmcx|coax)" ) )
            continue;

        const std::vector<MPad>& ps = it.pads;

        if( ps.empty() )
            continue;

        double cx = 0, cy = 0;

        for( const MPad& p : ps )
        {
            cx = cx + p.x;
            cy = cy + p.y;
        }

        cx = cx / ps.size();
        cy = cy / ps.size();

        auto inside = [&]( const std::vector<Pt>& pts )
        {
            bool c = false;

            for( size_t i = 0, j = pts.size() - 1; i < pts.size(); j = i++ )
            {
                if( ( pts[i][1] > cy ) != ( pts[j][1] > cy )
                    && cx < ( ( pts[j][0] - pts[i][0] ) * ( cy - pts[i][1] ) ) / ( pts[j][1] - pts[i][1] ) + pts[i][0] )
                    c = !c;
            }

            return c;
        };

        U8&  q = quietMap();
        bool marked = false;

        for( const MItem& z : m.items )
        {
            if( z.kind != MItem::ZONE || !z.zone.keepout )
                continue;

            const std::vector<std::vector<Pt>> polys = polysOf( z.zone );

            if( !std::any_of( polys.begin(), polys.end(), inside ) )
                continue;

            const U8 t = cellsIn( polys );

            if( G.clear.empty() )
                G.clear.assign( WH, 0 );

            for( size_t i = 0; i < t.size(); i++ )
            {
                if( t[i] )
                {
                    q[i] = 1;
                    G.clear[i] = 1;
                }
            }

            marked = true;
            // the ground beside the clear area is part of the antenna: a band of it stays whole, so no other net runs
            // along the edge
            const double bandW = !opts.antennaBand ? 1.2 : std::max( 0.0, *opts.antennaBand );

            if( bandW > 0 )
            {
                Box b{ INF, INF, -INF, -INF };

                for( const std::vector<Pt>& pts : polys )
                {
                    for( const Pt& pt : pts )
                        b = { std::min( b[0], pt[0] - bandW ), std::min( b[1], pt[1] - bandW ), std::max( b[2], pt[0] + bandW ), std::max( b[3], pt[1] + bandW ) };
                }

                if( const std::optional<CellBox> cb = cellBox( b ) )
                    fillBox( q, *cb );
            }
        }

        if( !marked )
        {
            Box b{ INF, INF, -INF, -INF };

            for( const MPad& p : ps )
                b = { std::min( b[0], p.x - 2.5 ), std::min( b[1], p.y - 2.5 ), std::max( b[2], p.x + 2.5 ), std::max( b[3], p.y + 2.5 ) };

            if( const std::optional<CellBox> cb = cellBox( b ) )
                fillBox( q, *cb );
        }

        for( const MPad& p : ps )
        {
            if( !p.net.empty() )
            {
                xtalNets.insert( p.net );
                feedNets.insert( p.net );
            }
        }
    }

    for( const MItem& it : m.items )
    {
        if( it.kind == MItem::FOOTPRINT )
        {
            for( const MPad& p : it.pads )
                padNames.set( key3( p.x, p.y ), ( !it.ref.empty() ? it.ref : std::string( "?" ) ) + "." + p.number );
        }
    }

    // Groups: a chip and the small parts that serve it (its capacitors, pull-ups, crystal, inductor) are one cluster,
    // and a person routes inside each cluster before anything runs between clusters.  A plan names them
    // (opts.groups); what it leaves out is found from the board: a small part belongs to the nearest chip it shares a
    // net with, within GROUP_REACH mm of a pad of that net, and a small part that hangs on a grouped one joins it.
    {
        struct FP
        {
            std::string                                    ref;
            const std::vector<MPad>*                       pads;
            JsMap<std::string, std::vector<const MPad*>>   nets;
        };

        std::vector<FP> fps;

        for( const MItem& it : m.items )
        {
            if( it.kind != MItem::FOOTPRINT || it.ref.empty() || it.pads.empty() )
                continue;

            FP f;
            f.ref = it.ref;
            f.pads = &it.pads;

            for( const MPad& p : it.pads )
            {
                if( !p.net.empty() )
                    f.nets.at( p.net ).push_back( &p );
            }

            fps.push_back( std::move( f ) );
        }

        for( auto& [name, refs] : opts.groups )
        {
            for( const std::string& r : refs )
                groupOf.set( r, name );
        }

        std::vector<FP*> chips, smallParts;

        for( FP& f : fps )
        {
            if( f.pads->size() >= 5 )
                chips.push_back( &f );
        }

        for( FP& f : fps )
        {
            if( f.pads->size() < 5 && !groupOf.has( f.ref ) )
                smallParts.push_back( &f );
        }

        for( FP* c : chips )
        {
            if( !groupOf.has( c->ref ) )
                groupOf.set( c->ref, c->ref );
        }

        auto reach = [&]( const FP& f, const FP& o, double lim )
        {
            double best = INF;

            for( auto& [n, ps] : f.nets )
            {
                const std::vector<const MPad*>* qs = o.nets.get( n );

                if( !qs )
                    continue;

                // a shared ground says nothing about whose part it is
                const double w = Rx( n, R"(^\/?(.*\/)?(A|D|P)?(GND|VSS)\w*$)" ) ? 1e3 : 0;

                for( const MPad* p : ps )
                {
                    for( const MPad* q : *qs )
                    {
                        const double d = jsHypot( p->x - q->x, p->y - q->y ) + w;

                        if( d < best )
                            best = d;
                    }
                }
            }

            return best <= lim ? best : INF;
        };

        for( FP* f : smallParts )
        {
            double      best = INF;
            std::string owner;

            for( FP* c : chips )
            {
                const double d = reach( *f, *c, GROUP_REACH );

                if( d < best )
                {
                    best = d;
                    owner = *groupOf.get( c->ref );
                }
            }

            if( !owner.empty() )
                groupOf.set( f->ref, owner );
        }

        for( int round = 0; round < 2; round++ )
        {
            for( FP* f : smallParts )
            {
                if( groupOf.has( f->ref ) )
                    continue;

                double      best = INF;
                std::string owner;

                for( FP* o : smallParts )
                {
                    const std::string* g = groupOf.get( o->ref );

                    if( !g || g->empty() || o == f )
                        continue;

                    const double d = reach( *f, *o, GROUP_REACH * 0.7 );

                    if( d < best )
                    {
                        best = d;
                        owner = *g;
                    }
                }

                if( !owner.empty() )
                    groupOf.set( f->ref, owner );
            }
        }
    }

    pref.clear();

    for( const auto& e : hv )
        pref.push_back( e[0] + e[1] > 20 ? ( e[0] - e[1] ) / ( e[0] + e[1] ) : 0 );

    auto nRoutable = [&]() { return (int) std::count_if( routable.begin(), routable.end(), []( uint8_t r ) { return r != 0; } ); };
    const double whole = outline ? polyArea( *outline ) : ( bounds[2] - bounds[0] ) * ( bounds[3] - bounds[1] );

    auto pouredArea = [&]( int l )
    {
        double a = 0;

        for( const ZONE& z : zones )
        {
            if( !z.net.empty() && has( z.layers, l ) && !z.polys.empty() )
                a += polyArea( z.polys[0] );
        }

        return a;
    };

    // An empty board has no habit yet: give it the usual one, alternate layers running across and along.
    if( !allow && opts.planes && L > 2 )   // off by default: closing the ground layer to tracks cost Ledify 20 points
    {
        for( int l = 1; l < L - 1; l++ )
        {
            const double a = pouredArea( l );
            bool         ground = false;

            for( const ZONE& z : zones )
            {
                if( has( z.layers, l ) && Rx( z.net, R"(^\/?(GND|AGND|DGND|PGND|VSS))" ) )
                    ground = true;
            }

            // a supply plane stays open to tracks: the owner runs a few signals on it (Ledify, Ember)
            if( ground && whole > 0 && a >= PLANE_COVER * whole && nRoutable() > 2 )
            {
                routable[l] = 0;
                planeLayers.push_back( copper[l] );
            }
        }
    }

    // The owner keeps inner planes whole and runs signals on the outer layers, the back as much as the front: a mm of
    // track on an inner layer a pour covers counts more, so a route takes the back first and a plane only when it
    // saves a lot.
    if( L > 2 && ( opts.planeCost ? *opts.planeCost : PLANE_COST ) > 1 )
    {
        const double        k = opts.planeCost ? *opts.planeCost : PLANE_COST;
        std::vector<double> lc( L, 1 );

        for( int l = 1; l < L - 1; l++ )
        {
            if( whole > 0 && pouredArea( l ) >= PLANE_COVER * whole )
                lc[l] = k;
        }

        if( std::any_of( lc.begin(), lc.end(), []( double c ) { return c != 1; } ) )
            G.layerCost = lc;
    }

    if( std::all_of( hv.begin(), hv.end(), []( const std::array<double, 2>& e ) { return e[0] + e[1] <= 20; } ) && nRoutable() > 1 )
    {
        int k = 0;
        pref.clear();

        for( uint8_t r : routable )
            pref.push_back( r ? ( k++ % 2 ? -0.5 : 0.5 ) : 0 );
    }

    G.routable = routable;

    // ---- what to connect: per net, a spanning tree over its islands of copper
    const bool            hasWant = opts.hasNets;
    std::set<std::string> want( opts.nets.begin(), opts.nets.end() );
    const bool            useZones = opts.zones;
    {
        std::vector<std::string> keys;

        for( auto& [key, net] : nl.nets )
        {
            if( !net.key.empty() && ( !hasWant || want.count( net.key ) ) )
                keys.push_back( net.key );
        }

        sizeForImpedance( keys );
    }

    // Routing only some nets still watches every poured net (the ground plane above all): a new track that cuts a
    // pad of it off its pour, or closes a loop round one, is answered by stitch() with a track of that net, so a
    // later route call never leaves a ground pad stranded.  Such a net gets no connections of its own here.
    // per layer, the cells two nets' pours both claim (a split plane, a pour over another): 2 there
    bool            sharedDone = false;
    std::vector<U8> sharedMemo;

    auto shared = [&]() -> std::vector<U8>&
    {
        if( sharedDone )
            return sharedMemo;

        std::vector<std::vector<int>> own( L );
        sharedMemo.assign( L, U8() );
        JsMap<std::string, int> ids;

        for( const ZONE& z : zones )
        {
            if( z.net.empty() )
                continue;

            int* idp = ids.get( z.net );
            int  id;

            if( !idp )
            {
                id = (int) ids.size() + 1;
                ids.set( z.net, id );
            }
            else
            {
                id = *idp;
            }

            const U8 t = cellsIn( z.polys );

            for( int l : z.layers )
            {
                if( own[l].empty() )
                    own[l].assign( WH, 0 );

                std::vector<int>& o = own[l];

                for( size_t i = 0; i < t.size(); i++ )
                {
                    if( t[i] )
                    {
                        if( !o[i] )
                        {
                            o[i] = id;
                        }
                        else if( o[i] != id )
                        {
                            if( sharedMemo[l].empty() )
                                sharedMemo[l].assign( WH, 0 );

                            sharedMemo[l][i] = 2;
                        }
                    }
                }
            }
        }

        sharedDone = true;
        return sharedMemo;
    };

    std::set<std::string> poured;

    if( useZones )
    {
        for( const ZONE& z : zones )
        {
            if( !z.net.empty() )
                poured.insert( z.net );
        }
    }

    for( auto& [netKey, net] : nl.nets )
    {
        if( net.key.empty() || ( hasWant && !want.count( net.key ) && !poured.count( net.key ) ) )
            continue;

        const bool                        watchOnly = hasWant && !want.count( net.key );
        std::vector<std::vector<AnchorP>> clusters;
        // A net this run pours: its fill as it is in the file predates these tracks and will be filled again, so the
        // pads it joins are not counted as joined: each island is taken as its tracks, vias and pads make it, and what
        // the new fill really joins is worked out by the pour model (pourState) and stitched where it falls short.
        const bool refill = useZones && std::any_of( zones.begin(), zones.end(), [&]( const ZONE& z ) { return z.net == net.key; } );
        // A teardrop is laid again too: two left from tracks that are gone may still touch and seem to join their pads.
        std::vector<std::vector<const MCond*>> groups;
        auto stale = [&]( const MCond* c ) { return c->kind == MCond::ZONE && ( refill || ( c->item && c->item->zone.teardrop ) ); };

        for( const MCluster* cl : net.clusters )
        {
            if( std::none_of( cl->items.begin(), cl->items.end(), stale ) )
            {
                groups.push_back( cl->items );
                continue;
            }

            std::vector<MCond>        conds;
            std::vector<const MCond*> ptrs;

            for( const MCond* c : cl->items )
            {
                if( !stale( c ) )
                {
                    conds.push_back( *c );
                    ptrs.push_back( c );
                }
            }

            const std::vector<int>                 roots = ClusterRoots( conds );
            JsMap<int, std::vector<const MCond*>> by;

            for( size_t i = 0; i < ptrs.size(); i++ )
                by.at( roots[i] ).push_back( ptrs[i] );

            for( auto& [r, g] : by )
                groups.push_back( g );
        }

        for( const std::vector<const MCond*>& items : groups )
        {
            std::vector<AnchorP> anchors;

            for( const MCond* c : items )
            {
                if( c->kind == MCond::ZONE )
                    continue;

                const std::vector<int> layers = layerIndexes( c->layers, copper );

                if( layers.empty() )
                    continue;

                for( const Pt& p : c->anchors )
                {
                    const int ix = (int) jsRound( ( p[0] - G.ox ) / G.g ), iy = (int) jsRound( ( p[1] - G.oy ) / G.g );

                    if( ix < 0 || iy < 0 || ix >= W_ || iy >= H_ || ( !G.outside.empty() && G.outside[iy * W_ + ix] ) )
                        continue;   // off the board: nothing to route to

                    AnchorP a = std::make_shared<Anchor>();
                    a->p = { p[0], p[1] };
                    a->layers = layers;
                    a->shape = c->kind == MCond::PAD || c->kind == MCond::VIA
                                       ? c->shape
                                       : mk( Shape::Circle( p[0], p[1], ( c->width ? c->width : 0.2 ) / 2 ) );
                    a->cluster = 0;

                    if( c->kind == MCond::PAD && c->pad->type == "smd" )
                    {
                        a->narrow = std::min( c->pad->w, c->pad->h );
                        a->axis = padAxis( *c->pad );
                    }

                    if( c->kind == MCond::PAD )
                    {
                        const MPad& pd = *c->pad;
                        a->pad = PadThermal{ pd.w, pd.h, pd.rot, pd.circle, pd.type == "thru_hole", pd.zoneConnect, pd.thermalAngle, pd.thermalGap, pd.thermalSpokeWidth };
                    }

                    anchors.push_back( a );
                }
            }

            if( !anchors.empty() )
            {
                for( const AnchorP& a : anchors )
                    a->grp = (int) clusters.size();

                clusters.push_back( anchors );
            }
        }

        // An unfilled zone of the net joins the pads it covers on its own layers once it is filled: those need no
        // track.  The remaining islands may reach the zone with a short track and a via instead of a long one.
        std::vector<const ZONE*> mine;

        if( useZones )
        {
            for( const ZONE& z : zones )
            {
                if( z.net == net.key )
                    mine.push_back( &z );
            }
        }

        int                              zoneCluster = -1;
        std::optional<std::vector<Node>> zoneCells;
        std::optional<Pour>              pour;
        std::vector<AnchorP>             anchors;

        for( const std::vector<AnchorP>& cl : clusters )
            anchors.insert( anchors.end(), cl.begin(), cl.end() );

        std::function<AnchorP( const AnchorP& )> planeEnd, dropAt;

        if( !mine.empty() )
        {
            auto inZone = [&]( const AnchorP& a )
            {
                for( const ZONE* z : mine )
                {
                    bool on = false;

                    for( int l : z->layers )
                    {
                        if( has( a->layers, l ) )
                            on = true;
                    }

                    if( on && inPolys( z->polys, a->p ) )
                        return true;
                }

                return false;
            };

            std::vector<int>                  covered;
            std::vector<std::vector<AnchorP>> rest;

            // a plane on a layer no pad of the net is on: the plane itself is the island the pads drop into
            // (drops into a supply plane: opt-in, they cost Ledify 21 points on its split +3V3/VBUS plane, Ember +1.4)
            auto inner = [&]( int l ) { return opts.planeDrops ? Rx( copper[l], R"(^In\d)", false ) : !routable[l]; };
            std::vector<const ZONE*> pz;

            for( const ZONE* z : mine )
            {
                if( std::any_of( z->layers.begin(), z->layers.end(), inner ) )
                    pz.push_back( z );
            }

            auto planeAnchor = [&]( const AnchorP& a, int pl )
            {
                AnchorP e = std::make_shared<Anchor>();
                e->p = { a->p[0], a->p[1] };
                e->layers = { pl };
                e->shape = mk( Shape::Circle( a->p[0], a->p[1], 0.01 ) );
                e->cluster = 0;
                e->plane = true;
                return e;
            };

            if( !pz.empty() && !watchOnly )
            {
                const int pl = *std::find_if( pz[0]->layers.begin(), pz[0]->layers.end(), inner );
                // only where the plane is really there: inside its outline, 0.6 mm in from the edge, and not where
                // another net's pour shares the layer (a split plane: the fill there may be the other net's)
                std::vector<const ZONE*> others;

                for( const ZONE& z : zones )
                {
                    if( z.net != net.key && has( z.layers, pl ) )
                        others.push_back( &z );
                }

                auto under = [pz, others]( const AnchorP& a )
                {
                    bool in = false;

                    for( const ZONE* z : pz )
                    {
                        if( inPolys( z->polys, a->p ) && edgeGap( z->polys, a->p ) >= 0.6 )
                        {
                            in = true;
                            break;
                        }
                    }

                    if( !in )
                        return false;

                    for( const ZONE* z : others )
                    {
                        if( inPolys( z->polys, a->p ) || edgeGap( z->polys, a->p ) < 0.6 )
                            return false;
                    }

                    return true;
                };

                planeEnd = [under, planeAnchor, pl]( const AnchorP& a ) -> AnchorP
                {
                    return under( a ) && !has( a->layers, pl ) ? planeAnchor( a, pl ) : nullptr;
                };

                bool anyIn = false;

                for( const std::vector<AnchorP>& cl : clusters )
                {
                    if( std::any_of( cl.begin(), cl.end(), inZone ) )
                        anyIn = true;
                }

                if( !anyIn )
                {
                    auto it = std::find_if( anchors.begin(), anchors.end(), under );

                    if( it != anchors.end() )
                    {
                        AnchorP e = planeEnd( *it );
                        clusters.push_back( { e ? e : *it } );
                    }
                }
            }

            // the same drop for the shortcut pass after routing, whether or not planeDrops is on: any inner plane of the net
            {
                auto innerName = [&]( int l ) { return Rx( copper[l], R"(^In\d)", false ); };
                std::vector<ZONE> pzi;

                for( const ZONE* z : mine )
                {
                    if( std::any_of( z->layers.begin(), z->layers.end(), innerName ) )
                        pzi.push_back( *z );
                }

                if( !pzi.empty() && !watchOnly )
                {
                    const int         pl = *std::find_if( pzi[0].layers.begin(), pzi[0].layers.end(), innerName );
                    std::vector<ZONE> others;

                    for( const ZONE& z : zones )
                    {
                        if( z.net != net.key && has( z.layers, pl ) )
                            others.push_back( z );
                    }

                    // the zones are copied: the net keeps this function after build() has gone
                    dropAt = [pzi, others, pl]( const AnchorP& a ) -> AnchorP
                    {
                        if( a->plane || has( a->layers, pl ) )
                            return nullptr;

                        bool in = false;

                        for( const ZONE& z : pzi )
                        {
                            if( inPolys( z.polys, a->p ) && edgeGap( z.polys, a->p ) >= 0.6 )
                            {
                                in = true;
                                break;
                            }
                        }

                        if( !in )
                            return nullptr;

                        for( const ZONE& z : others )
                        {
                            if( inPolys( z.polys, a->p ) || edgeGap( z.polys, a->p ) < 0.6 )
                                return nullptr;
                        }

                        AnchorP e = std::make_shared<Anchor>();
                        e->p = { a->p[0], a->p[1] };
                        e->layers = { pl };
                        e->shape = mk( Shape::Circle( a->p[0], a->p[1], 0.01 ) );
                        e->cluster = 0;
                        e->plane = true;
                        return e;
                    };
                }
            }

            for( size_t i = 0; i < clusters.size(); i++ )
            {
                if( std::any_of( clusters[i].begin(), clusters[i].end(), inZone ) )
                    covered.push_back( (int) i );
                else
                    rest.push_back( clusters[i] );
            }

            if( !covered.empty() )
            {
                std::vector<AnchorP> merged;

                for( int i : covered )
                    merged.insert( merged.end(), clusters[i].begin(), clusters[i].end() );

                zoneCovered += (int) covered.size() - 1;
                clusters.clear();
                clusters.push_back( merged );
                clusters.insert( clusters.end(), rest.begin(), rest.end() );
                zoneCluster = 0;
                zoneCells = std::vector<Node>();
                Pour pr;
                pr.mask.assign( L, U8() );
                pr.width = -INF;
                pr.clr = std::max( s.netClearance( net.key ), s.minClearance );

                for( const ZONE* z : mine )
                {
                    pr.width = std::max( pr.width, z->minW );
                    pr.clr = std::max( pr.clr, z->clr );
                }

                pr.gap = mine[0]->gap;
                pr.conn = mine[0]->conn;
                pr.bw = mine[0]->bw;

                for( const ZONE* z : mine )
                {
                    const U8 t = cellsIn( z->polys );

                    for( int l : z->layers )
                    {
                        if( pr.mask[l].empty() )
                            pr.mask[l].assign( WH, 0 );

                        U8&       mk_ = pr.mask[l];
                        const U8* sh = opts.splitPlaneEnds ? &shared()[l] : nullptr;

                        if( sh && sh->empty() )
                            sh = nullptr;

                        for( size_t i = 0; i < t.size(); i++ )
                        {
                            if( t[i] && !( !G.noPour.empty() && G.noPour[i] ) )
                            {
                                mk_[i] = 1;

                                // where pours of two nets overlap, the fill may be the other's: no end there
                                if( !sh || ( *sh )[i] != 2 )
                                    zoneCells->push_back( { (int) ( i % W_ ), (int) ( i / W_ ), l } );
                            }
                        }
                    }
                }

                pour = std::move( pr );
            }
        }

        if( clusters.size() < 2 && !pour )
            continue;

        for( size_t i = 0; i < clusters.size(); i++ )
        {
            for( const AnchorP& a : clusters[i] )
                a->cluster = (int) i;
        }

        if( watchOnly && !pour )
            continue;

        NetInfoP info = std::make_shared<NetInfo>();
        info->key = net.key;
        info->cls = classFor( net.key );
        info->clusters = (int) clusters.size();
        info->zoneCells = zoneCells;
        info->zoneCluster = zoneCluster;
        info->guide = guideFor( net.key );
        info->hasAnchors = true;
        info->anchors = anchors;
        info->pour = pour;
        info->drop = dropAt;

        // Prim's tree over the islands through their nearest anchors (the ratsnest)
        // A differential pair's net passes through its in-line parts: a connector's twin pins are bridged first, and
        // a chip joins the ESD part or series resistor beside the connector, never the connector's other pin past it.
        const bool isPair = !!pairName( net.key );

        auto partOf = [&]( size_t i )
        {
            for( const AnchorP& a : clusters[i] )
            {
                const std::string* r = padNames.get( key3( a->p ) );

                if( r && !r->empty() )
                    return partOfName( *r );
            }

            return "#" + std::to_string( i );
        };

        std::vector<std::string> parts;

        if( isPair )
        {
            for( size_t i = 0; i < clusters.size(); i++ )
                parts.push_back( partOf( i ) );
        }

        auto isConn = [&]( const std::string& r ) { return Rx( r, R"(^(J|P|CN|USB|X)\d)" ); };

        struct EDGE
        {
            double  d = 0;
            AnchorP a, b;
            bool    ok = false;
        };

        auto near_ = [&]( size_t i, size_t j )
        {
            EDGE best;

            for( const AnchorP& a : clusters[i] )
            {
                for( const AnchorP& b : clusters[j] )
                {
                    const double d = jsHypot( a->p[0] - b->p[0], a->p[1] - b->p[1] );

                    if( !best.ok || d < best.d )
                        best = { d, a, b, true };
                }
            }

            // straight down into the plane beats a track to a far pad; a pad of the net close by is joined by track
            // instead, as people do (one via serves the pads that stand together)
            if( planeEnd && zoneCluster == 0 && ( i == 0 || j == 0 ) && best.d > PLANE_HOP_MM )
            {
                for( const AnchorP& a : clusters[i == 0 ? j : i] )
                {
                    if( AnchorP e = planeEnd( a ) )
                    {
                        best = i == 0 ? EDGE{ PLANE_HOP_MM, e, a, true } : EDGE{ PLANE_HOP_MM, a, e, true };
                        break;
                    }
                }
            }

            return best;
        };

        auto cost = [&]( size_t i, size_t j, const EDGE& e )
        {
            return !isPair ? e.d : parts[i] == parts[j] ? e.d * 0.01 : e.d + ( isConn( parts[i] ) || isConn( parts[j] ) ? 5 : 0 );
        };

        std::vector<bool>   inTree( clusters.size(), false );
        std::vector<EDGE>   bestTo( clusters.size() );
        std::vector<double> bestCost( clusters.size(), INF );

        auto update = [&]( size_t k )
        {
            for( size_t j = 0; j < clusters.size(); j++ )
            {
                if( inTree[j] )
                    continue;

                const EDGE   e = near_( k, j );
                const double c = cost( k, j, e );

                if( !bestTo[j].ok || c < bestCost[j] )
                {
                    bestTo[j] = e;
                    bestCost[j] = c;
                }
            }
        };

        inTree[0] = true;
        update( 0 );

        for( size_t n = 1; n < ( watchOnly ? 0 : clusters.size() ); n++ )
        {
            int j = -1;

            for( size_t i = 0; i < clusters.size(); i++ )
            {
                if( !inTree[i] && ( j < 0 || bestCost[i] < bestCost[j] ) )
                    j = (int) i;
            }

            inTree[j] = true;
            const EDGE   e = bestTo[j];
            const double room = std::min( roomAt( *e.a, net.key ), roomAt( *e.b, net.key ) );
            ConnP        conn = std::make_shared<Conn>();
            conn->id = (int) conns.size();
            conn->net = net.key;
            conn->cls = classFor( net.key, room );
            conn->a = e.b;
            conn->b = e.a;
            conn->len = e.d;
            conns.push_back( conn );
            info->conns.push_back( conn );
            update( j );
        }

        nets.push_back( info );
    }

    // A thermal pad on a poured layer keeps the board's minimum of spokes (min_resolved_spokes): that many of its spokes
    // that would reach the fill on the bare board are kept free of other nets' tracks, as copper of its net.
    {
        const int need = s.minResolvedSpokes;

        for( const NetInfoP& net : nets )
        {
            if( !net->pour || net->anchors.empty() || need <= 0 )
                continue;

            const Pour& pour = *net->pour;

            for( const AnchorP& a : net->anchors )
            {
                if( !a->pad || !a->shape )
                    continue;

                const PadThermal& pd = *a->pad;
                const int         k0 = pd.conn >= 0 ? pd.conn : pour.conn;

                if( ( k0 == 3 ? ( pd.tht ? 1 : 2 ) : k0 ) != 1 )
                    continue;

                const double          reach = ( pd.gap >= 0 ? pd.gap : pour.gap ) + pour.width / 2, bw = pd.bw >= 0 ? pd.bw : pour.bw;
                const std::vector<Pt> tips = spokeTips( pd, reach + G.g );

                for( int l : a->layers )
                {
                    const U8& m = pour.mask[l];

                    if( m.empty() )
                        continue;

                    int n = 0;

                    for( const Pt& t : tips )
                    {
                        if( n >= need )
                            break;

                        const Pt  e{ r6( a->p[0] + t[0] ), r6( a->p[1] + t[1] ) };
                        const int ix = (int) jsRound( ( e[0] - G.ox ) / G.g ), iy = (int) jsRound( ( e[1] - G.oy ) / G.g );

                        if( ix < 0 || iy < 0 || ix >= G.W || iy >= G.H || !m[iy * G.W + ix] )
                            continue;

                        const Shape sh = Shape::Seg( { a->p[0], a->p[1] }, e, bw / 2 );

                        if( !clearOf( sh, l, net->key, pour.clr ) )
                            continue;

                        ObstacleP o = std::make_shared<Obstacle>();
                        o->net = net->key; o->layers = { l }; o->shape = mk( sh ); o->clr = pour.clr;
                        G.obstacles.at( o->net ).push_back( o );
                        spokeObs.push_back( o );

                        for( auto& [key, c] : G.classes )
                            stampClass( G, *c, *o, 1, true );

                        oidx.reset();
                        n++;
                    }
                }
            }
        }
    }

    rows = fineRows();

    if( !opts.escapesOff )
        fanout();
}

// ------------------------------------------------------------------ fan-out before routing (fanout.ts)

/// The fine-pitch rows of the board, by key: Copper's needs_fanout (fanout.py) picks the parts, those with a row
/// where two tracks do not fit between neighbouring pads (pitch < 2 (w + clr) + pad width, at the board's own track
/// and clearance) or with 16 pads or more; every SMD row of such a part counts.
JsMap<std::string, FanRow> Router::fineRows()
{
    JsMap<std::string, FanRow> out;
    const double w = s.trackWidth ? s.trackWidth : 0.25, clr = std::max( s.clearance ? s.clearance : 0.2, s.minClearance );
    JsMap<const MItem*, std::vector<const MCond*>> byPart;

    for( const MCond& c : m.netlist.conductors )
    {
        if( c.kind == MCond::PAD && c.pad && c.pad->type == "smd" && c.item && c.layers.size() == 1 )
            byPart.at( c.item ).push_back( &c );
    }

    for( auto& [part, cs] : byPart )
    {
        if( cs.size() < 3 )
            continue;

        double cx = 0, cy = 0;

        for( const MCond* c : cs )
        {
            cx = cx + c->pad->x;
            cy = cy + c->pad->y;
        }

        cx = cx / cs.size();
        cy = cy / cs.size();
        // pads longer than wide: their long axis is the way out of the part
        std::vector<FanRowPad> pads;

        for( const MCond* c : cs )
        {
            if( !( std::max( c->pad->w, c->pad->h ) >= 1.2 * std::min( c->pad->w, c->pad->h ) ) )
                continue;

            const std::string  k = key3( c->pad->x, c->pad->y );
            const std::string* nm = padNames.get( k );
            FanRowPad          q;
            q.name = nm && !nm->empty() ? *nm : k;
            q.p = { c->pad->x, c->pad->y };
            q.len = std::max( c->pad->w, c->pad->h );
            q.across = std::min( c->pad->w, c->pad->h );
            q.axis = padAxis( *c->pad );
            auto it = std::find( G.layers.begin(), G.layers.end(), c->layers[0] );
            q.layer = it == G.layers.end() ? -1 : (int) ( it - G.layers.begin() );

            if( q.layer >= 0 && G.routable[q.layer] )
                pads.push_back( q );
        }

        const std::vector<FanRow> prs = padRows( pads, { cx, cy } );

        if( prs.empty() )
            continue;

        auto dense = [&]( const FanRow& r )
        {
            double pitch = INF, across = -INF;

            for( size_t i = 1; i < r.pads.size(); i++ )
                pitch = std::min( pitch, jsHypot( r.pads[i]->p[0] - r.pads[i - 1]->p[0], r.pads[i]->p[1] - r.pads[i - 1]->p[1] ) );

            for( const FanPadP& p : r.pads )
                across = std::max( across, p->across );

            return pitch < 2 * ( w + clr ) + across - 1e-9;
        };

        if( cs.size() < 16 && !std::any_of( prs.begin(), prs.end(), dense ) )
            continue;

        for( const FanRow& r : prs )
            out.set( r.pads[0]->name + "~" + r.pads.back()->name + "@" + key3( r.pads[0]->p ), r );
    }

    return out;
}

/// The rows (keys of `rows`) with a pin that ends a connection this run left open: the pins a plain route left boxed in.
std::vector<std::string> Router::boxedRows()
{
    std::unordered_map<std::string, std::string> at;

    for( auto& [k, r] : rows )
    {
        for( const FanPadP& p : r.pads )
            at[key3( p->p )] = k;
    }

    std::set<std::string> out;

    for( const ConnP& c : conns )
    {
        if( c->nodes || c->moot )
            continue;

        std::vector<AnchorP> as{ c->a, c->b };

        if( c->ends )
        {
            as.push_back( c->ends->first );
            as.push_back( c->ends->second );
        }

        for( const AnchorP& a : as )
        {
            auto it = at.find( key3( a->p ) );

            if( it != at.end() && !it->second.empty() )
                out.insert( it->second );
        }
    }

    return std::vector<std::string>( out.begin(), out.end() );
}

/// Escape every connected pin of the fine-pitch rows (those of `escapeRows` when given) before anything is routed,
/// and move the ends of its connections to the escapes.  The pins whose net goes elsewhere keep their lane even when
/// they get no escape.
void Router::fanout()
{
    std::vector<int> all;

    for( size_t i = 0; i < G.layers.size(); i++ )
        all.push_back( (int) i );

    struct END
    {
        std::vector<AnchorP> anchors;   // a Set: each once, in the order met
        std::vector<ConnP>   conns;
        std::vector<AnchorP> other;
    };

    JsMap<std::string, END> ends;

    for( const NetInfoP& net : nets )
    {
        for( const ConnP& c : net->conns )
        {
            for( int side = 0; side < 2; side++ )
            {
                const AnchorP& a = side == 0 ? c->a : c->b;
                const AnchorP& b = side == 0 ? c->b : c->a;

                if( !a->axis || !a->narrow || !*a->narrow || a->plane )
                    continue;

                END& e = ends.at( key3( a->p ) );

                if( std::find( e.anchors.begin(), e.anchors.end(), a ) == e.anchors.end() )
                    e.anchors.push_back( a );

                e.conns.push_back( c );
                e.other.push_back( b );
            }
        }
    }

    std::vector<FanRow> frows;

    for( auto& [k, r] : rows )
    {
        if( !opts.hasEscapeRows || std::find( opts.escapeRows.begin(), opts.escapeRows.end(), k ) != opts.escapeRows.end() )
            frows.push_back( r );
    }

    if( frows.empty() )
        return;

    // a job for every pin that ends a connection; pins of a differential pair, an RF feed, or with copper of their
    // net already on them only keep their lane (near = 0: no escape of their own)
    JsMap<std::string, FanJobP>                  jobs;
    std::unordered_map<std::string, std::string> at;

    for( const FanRow& r : frows )
    {
        for( const FanPadP& pad : r.pads )
        {
            END* e = ends.get( key3( pad->p ) );

            if( !e || jobs.has( pad->name ) )
                continue;

            const ConnP&     c = e->conns[0];
            const RuleClassP cls = c->cls;
            const NetInfoP   net = netOf( c->net );
            double           near_ = INF;
            Pt               partner = e->other[0]->p;
            bool             off = true;

            for( const AnchorP& o : e->other )
            {
                const double d = jsHypot( o->p[0] - pad->p[0], o->p[1] - pad->p[1] );

                if( d < near_ )
                {
                    near_ = d;
                    partner = o->p;
                }

                if( has( o->layers, pad->layer ) )
                    off = false;
            }

            const AnchorP& a = e->anchors[0];
            int            same = 0;

            for( const AnchorP& x : net->anchors )
            {
                if( x->cluster == a->cluster )
                    same++;
            }

            const bool crowd = same > 1;

            // leaving supply pins out too cost Ember 3 (17 -> 20 open)
            if( pairName( c->net ) || kindOf( c->net ) == "rf" || crowd || net->guide.hasAllowed )
                near_ = 0;

            FanJobP j = std::make_shared<FanJob>();
            j->pad = pad; j->net = c->net; j->w = std::min( cls->width, pad->across ); j->clr = cls->clr; j->viaD = cls->viaD;
            j->viaDrill = cls->viaDrill; j->partner = partner; j->near_ = near_;
            j->offLayer = off && net->guide.allowVias && allowVias;

            // the smallest via the rules allow, for a pin the class's via cannot leave (0.4 / 0.2 mm beside a 0.4 mm pitch row)
            if( opts.smallVias )
            {
                if( const std::optional<SmallVia> sm = smallVia( cls->viaD, cls->viaDrill ) )
                {
                    j->hasSmall = true;
                    j->smallViaD = sm->viaD;
                    j->smallViaDrill = sm->viaDrill;
                }
            }

            jobs.set( pad->name, j );
            at[pad->name] = key3( pad->p );
        }
    }

    std::map<const Escape*, std::vector<ObstacleP>> live;

    auto add = [&]( const ObstacleP& o ) { G.obstacles.at( o->net ).push_back( o ); };

    Why why;

    auto cellsOf = [&]( const Shape& sh )
    {
        std::vector<int> out;
        std::vector<Pt>  pts;

        if( sh.t == Shape::CIRCLE )
            pts.push_back( { sh.x, sh.y } );

        if( sh.t == Shape::SEG )
        {
            const int n = std::max( 1.0, std::ceil( jsHypot( sh.b[0] - sh.a[0], sh.b[1] - sh.a[1] ) / ( G.g / 2 ) ) );

            for( int k = 0; k <= n; k++ )
                pts.push_back( { sh.a[0] + ( sh.b[0] - sh.a[0] ) * k / n, sh.a[1] + ( sh.b[1] - sh.a[1] ) * k / n } );
        }

        for( const Pt& p : pts )
        {
            const double ix = jsRound( ( p[0] - G.ox ) / G.g ), iy = jsRound( ( p[1] - G.oy ) / G.g );
            out.push_back( ix < 0 || iy < 0 || ix >= G.W || iy >= G.H ? -1 : (int) iy * G.W + (int) ix );
        }

        return out;
    };

    FanCtx ctx;

    ctx.hit = [&]( const Shape& sh, int l, const std::string& net, double clr ) -> std::optional<std::string>
    {
        for( int i : cellsOf( sh ) )
        {
            if( i < 0 || ( !G.outside.empty() && G.outside[i] ) || ( !G.keep[l].empty() && G.keep[l][i] ) )
                return std::string( "keep-out" );
        }

        if( clearOf( sh, l, net, clr, &why ) )
            return std::nullopt;

        return !why.net.empty() ? why.net : std::string( "edge" );
    };

    ctx.viaHit = [&]( const Pt& p, const FanJob& j ) -> std::optional<std::string>
    {
        const Shape  sh = Shape::Circle( p[0], p[1], j.viaD / 2 );
        const double clr = std::max( j.clr, G.holeClr + HOLE_SLACK - ( j.viaD - j.viaDrill ) / 2 );

        for( int i : cellsOf( sh ) )
        {
            if( i < 0 || G.noVia[i] || ( !G.outside.empty() && G.outside[i] ) )
                return std::string( "keep-out" );
        }

        if( const std::vector<ObstacleP>* list = G.obstacles.get( j.net ) )
        {
            for( const ObstacleP& o : *list )
            {
                // touching its own pad is fine, sitting on it is not
                if( o->pad && o->layers.size() < G.layers.size() && pointGap( *o->shape, p[0], p[1] ) < j.viaD * 0.3 )
                    return std::string( "via in pad" );
            }
        }

        for( int l : all )
        {
            if( !clearOf( sh, l, j.net, clr, &why ) )
                return !why.net.empty() ? why.net : std::string( "edge" );
        }

        return std::nullopt;
    };

    ctx.place = [&]( const EscapeP& e )
    {
        const FanJobP          j = *jobs.get( e->pad->name );
        std::vector<ObstacleP> obs;

        for( const auto& [a, b] : e->segs )
        {
            ObstacleP o = std::make_shared<Obstacle>();
            o->net = e->net; o->layers = { e->pad->layer }; o->shape = mk( Shape::Seg( a, b, e->w / 2 ) ); o->clr = j->clr;
            obs.push_back( o );
        }

        if( e->via )
        {
            ObstacleP o = std::make_shared<Obstacle>();
            o->net = e->net; o->layers = all; o->shape = mk( Shape::Circle( ( *e->via )[0], ( *e->via )[1], j->viaD / 2 ) );
            o->clr = std::max( j->clr, G.holeClr + HOLE_SLACK - ( j->viaD - j->viaDrill ) / 2 ); o->thru = *e->via; o->drill = j->viaDrill;
            obs.push_back( o );
        }

        for( const ObstacleP& o : obs )
            add( o );

        live[e.get()] = obs;
        oidx.reset();
    };

    ctx.unplace = [&]( const EscapeP& e )
    {
        auto                    it = live.find( e.get() );
        std::vector<ObstacleP>  obs = it == live.end() ? std::vector<ObstacleP>() : it->second;
        std::vector<ObstacleP>* l = G.obstacles.get( e->net );

        if( l )
        {
            std::vector<ObstacleP> kept;

            for( const ObstacleP& o : *l )
            {
                if( std::find( obs.begin(), obs.end(), o ) == obs.end() )
                    kept.push_back( o );
            }

            *l = kept;
        }

        live.erase( e.get() );
        oidx.reset();
    };

    const FanResult fr = AR::fanout( frows, jobs, ctx, opts.escapeDepth, opts.escapeSpread ? *opts.escapeSpread : SPREAD, opts.escapeSmall );
    const std::vector<EscapeP>& escapes = fr.escapes;

    // the escapes are board copper of their nets from here on, and their ends are where the connections start
    for( const EscapeP& e : escapes )
    {
        const std::vector<ObstacleP>& obs = live[e.get()];
        escapeObs.insert( escapeObs.end(), obs.begin(), obs.end() );

        for( auto& [key, c] : G.classes )
        {
            for( const ObstacleP& o : obs )
                stampClass( G, *c, *o, 1, true );
        }

        const FanJobP              j = *jobs.get( e->pad->name );
        const std::vector<AnchorP> anchors = ends.get( at[e->pad->name] )->anchors;
        Laid                       ld;
        ld.e = e; ld.anchors = anchors; ld.obs = obs;

        for( const AnchorP& a : anchors )
            ld.orig.push_back( *a );

        const int endPid = newPid();   // the anchors share the escape's end point

        for( const AnchorP& a : anchors )
        {
            a->p = e->end;
            a->pid = endPid;

            if( e->via )
            {
                a->layers.clear();

                for( int l : all )
                {
                    if( G.routable[l] )
                        a->layers.push_back( l );
                }
            }
            else
            {
                a->layers = { e->pad->layer };
            }

            a->shape = mk( Shape::Circle( e->end[0], e->end[1], e->via ? j->viaD / 2 : e->w / 2 ) );
            a->narrow = e->w;

            if( e->via )
                a->axis.reset();
            else
                a->axis = e->n;
        }

        padNames.set( key3( e->end ), e->pad->name );
        laid.push_back( std::move( ld ) );
    }

    // the lane kept goes on past each stub's end, as fanoutLanes keeps it past a pad's: only the pin's own net may
    // use it, so a neighbour's route cannot turn across in front of a stub and box it in
    const double lane = opts.fanoutLanesOff ? 0 : opts.fanoutLanes ? *opts.fanoutLanes : 0.25;

    if( lane > 0 )
    {
        for( const EscapeP& e : escapes )
        {
            if( e->via )
                continue;

            const FanJobP j = *jobs.get( e->pad->name );
            const Pt      b{ e->end[0] + e->n[0] * lane, e->end[1] + e->n[1] * lane };

            if( ctx.hit( Shape::Seg( e->end, b, e->w / 2 ), e->pad->layer, e->net, j->clr ) )
                continue;

            ObstacleP o = std::make_shared<Obstacle>();
            o->net = e->net; o->layers = { e->pad->layer }; o->shape = mk( Shape::Seg( e->end, b, 0.05 ) ); o->clr = j->clr;
            add( o );
            escapeObs.push_back( o );

            for( auto& [key, c] : G.classes )
                stampClass( G, *c, *o, 1, true );

            oidx.reset();
        }
    }

    oidx.reset();
    FanReport rep;
    rep.escapes = (int) escapes.size();

    for( const EscapeP& e : escapes )
    {
        if( e->isVia )
            rep.via++;
        else
            rep.ring++;
    }

    rep.used = 0;
    rep.boxed = fr.boxed;
    rep.rows = (int) frows.size();
    fanReport = rep;
}

/// The rule class a net routes with (its netclass's track width, clearance and via), built on first use.
RuleClassP Router::classFor( const std::string& netKey, double cap, double want, bool smallViaWanted )
{
    const MNetclass nc = s.netclassOf( netKey );
    const NetPlan*  plan = opts.planOf( netKey );
    const double    pw = plan && plan->width > 0 ? plan->width : 0;
    const double    zw = pw ? 0 : zWidth.value( netKey, 0 );   // a plan's own width stands; else the width its impedance asks for
    double          width = std::max( pw ? pw : zw ? zw : std::max( nc.hasTrack ? nc.track_width : s.trackWidth, want ), s.minTrackWidth );

    // A fine-pitch pad only has room for so wide a track between its neighbours: a connection that ends on one runs
    // as wide as that room allows, as people neck tracks down at such pads.
    if( cap < width )
        width = std::max( { s.minTrackWidth ? s.minTrackWidth : 0.1, 0.1, std::floor( cap * 100 + 1e-6 ) / 100 } );

    const double clr = std::max( s.netClearance( netKey ), s.minClearance );
    const double viaD0 = std::max( nc.hasViaD ? nc.via_diameter : s.viaDiameter, s.minViaDiameter );
    double       viaD = viaD0, viaDrill = std::max( nc.hasViaDrill ? nc.via_drill : s.viaDrill, s.minThroughDrill );

    // The smallest via Board Setup permits, for a connection the class's own via cannot serve (a ball in a grid
    // array has no room for it).  Only when the board states its minimums; the hole keeps its annular ring.
    if( smallViaWanted )
    {
        if( const std::optional<SmallVia> sm = smallVia( viaD0, viaDrill ) )
        {
            viaD = sm->viaD;
            viaDrill = sm->viaDrill;
        }
    }

    const std::string kind = relax ? std::string() : kindFor( netKey );
    const bool        open = G.quiet.empty() || xtalNets.count( netKey ) || isGroundName( netKey );
    // an antenna's clear area takes its feed and nothing else, not even ground (no pour reaches there to join it)
    const bool        feed = feedNets.count( netKey ) != 0;
    const std::string key = JsNumber( width ) + "/" + JsNumber( clr ) + "/" + JsNumber( viaD ) + "/" + JsNumber( viaDrill )
                            + ( !kind.empty() ? "/" + kind : "" ) + ( open ? "" : "/q" ) + ( feed ? "/f" : "" );

    if( RuleClassP* c = G.classes.get( key ) )
        return *c;

    RuleClassP c = buildClass( G, key, width, clr, viaD, viaDrill, kind, open, feed );

    for( const ConnP& o : conns )
    {
        if( o->nodes )
        {
            for( const ObstacleP& sh : o->shapes )
                stampClass( G, *c, *sh, 1, false );
        }
    }

    return c;
}

/// The smallest via Board Setup's constraints permit (its hole keeps the minimum annular ring), when it is smaller
/// than `viaD`; nothing when the board states no minimums or its via is already that small.
std::optional<SmallVia> Router::smallVia( double viaD, double viaDrill ) const
{
    if( !( s.minViaDiameter > 0 && s.minThroughDrill > 0 && s.minViaDiameter < viaD - 1e-6 ) )
        return std::nullopt;

    const double d = std::max( s.minViaDiameter, s.minThroughDrill + 2 * ( s.minViaAnnular ? s.minViaAnnular : 0.05 ) );

    if( d < viaD - 1e-6 )
        return SmallVia{ d, std::min( viaDrill, s.minThroughDrill ) };

    return std::nullopt;
}

/// The net's kind, as planned or by name.
std::string Router::kindOf( const std::string& netKey )
{
    if( const std::string* k = kindMemo.get( netKey ) )
        return *k;

    const NetPlan* plan = opts.planOf( netKey );
    std::string    k = plan && !plan->kind.empty() ? plan->kind
                                                   : netKind( netKey, pairNets.count( netKey ) ? std::optional<bool>( true ) : std::nullopt );
    kindMemo.set( netKey, k );
    return k;
}

/// The kind a net's rule class carries: none when the board has nothing sensitive on it (or separation is off), and
/// none for supply nets, which every domain shares.
std::string Router::kindFor( const std::string& netKey )
{
    if( !domains )
    {
        JsSet<std::string> names;

        for( auto& [k, list] : G.obstacles )
            names.add( k );

        for( auto& [k, plan] : opts.netOpts )
            names.add( k );

        names.erase( "" );

        {
            struct PN
            {
                std::string p, n;
            };

            JsMap<std::string, PN> by;

            for( const std::string& n : names )
            {
                if( const std::optional<PAIR_NAME> k = pairName( n ) )
                {
                    PN& e = by.at( k->base );
                    ( k->pol > 0 ? e.p : e.n ) = n;
                }
            }

            for( auto& [base, e] : by )
            {
                if( !e.p.empty() && !e.n.empty() )
                {
                    pairNets.insert( e.p );
                    pairNets.insert( e.n );
                }
            }

            kindMemo.clear();
        }

        bool sensitive = false;

        if( !opts.separateOff )
        {
            for( const std::string& n : names )
            {
                const std::string k = kindOf( n );

                if( k == "analog" || k == "rf" )
                {
                    sensitive = true;
                    break;
                }
            }
        }

        domains = sensitive;

        if( *domains )
        {
            const double base = std::max( s.clearance ? s.clearance : 0.2, s.minClearance );
            const double quiet = opts.sepQuiet ? *opts.sepQuiet : std::max( 2 * base, 0.3 ),
                         noisy = opts.sepNoisy ? *opts.sepNoisy : std::max( 3 * base, 0.5 );
            sepQuietGap = quiet;
            sepNoisyGap = noisy;

            auto sens = []( const std::string& k ) { return k == "analog" || k == "rf"; };
            auto loud = []( const std::string& k ) { return k == "switching" || k == "fast"; };

            G.kinds = [this]( const std::string& n )
            {
                const std::string k = kindOf( n );
                return k == "supply" ? std::string() : k;
            };

            {
                // a Uint8Array in route.ts: the count wraps at 256
                U16          near_( (size_t) G.W * G.H, 0 );
                const double reach = opts.sepNearPads ? *opts.sepNearPads : 1.2;

                for( auto& [k, list] : G.obstacles )
                {
                    for( const ObstacleP& ob : list )
                    {
                        if( ob->pad )
                            stamp( G, near_, *ob->shape, reach, 1 );
                    }
                }

                G.nearPad.assign( near_.size(), 0 );

                for( size_t i = 0; i < near_.size(); i++ )
                    G.nearPad[i] = (uint8_t) near_[i];
            }

            G.sep = [quiet, noisy, sens, loud]( const std::string& a, const std::string& b ) -> double
            {
                return a == b || a == "supply" || b == "supply" ? 0
                       : sens( a ) && sens( b )                 ? quiet
                       : sens( a )                              ? ( loud( b ) ? noisy : quiet )
                       : sens( b )                              ? ( loud( a ) ? noisy : quiet )
                                                                : 0;
            };
        }
    }

    if( !*domains )
        return std::string();

    const std::string k = kindOf( netKey );
    return k == "supply" ? std::string() : k;
}

/// The width a plain signal is drawn at where there is room: people route at 0.2 mm and neck down only at a
/// fine-pitch pin, whatever minimum the net class allows.  0 for a net whose width is set by a plan, an impedance or
/// a pair.
double Router::signalWidth( const Conn& c )
{
    const double want = opts.signalWidth ? *opts.signalWidth : 0.2;

    if( !( want > 0 ) || c.pair || isSupply( c.net ) )
        return 0;

    const NetPlan* plan = opts.planOf( c.net );

    if( ( plan && plan->width > 0 ) || zWidth.value( c.net, 0 ) )
        return 0;

    return want;
}

/// Supply nets carry the board's current: where the net has no class or plan of its own, they run wider.
double Router::powerWidth( const std::string& netKey )
{
    if( ( opts.powerWidth && *opts.powerWidth == 0 ) || !isSupply( netKey ) )
        return 0;

    const NetPlan* plan = opts.planOf( netKey );

    if( plan && plan->width )
        return 0;

    const MNetclass nc = s.netclassOf( netKey );

    if( s.hasDefault && !nc.isDefault )
        return 0;

    const double w = nc.hasTrack ? nc.track_width : s.trackWidth;
    return opts.powerWidth && *opts.powerWidth > 0 ? *opts.powerWidth : std::min( 0.5, std::max( 0.3, w * 2 ) );
}

/// The vias a connection of a net may use.  A USB data line takes none (guideFor), with one exception: the
/// connection that joins a reversible connector's twin pins (USB-C A6/B6, A7/B7).  The four pads alternate D-, D+,
/// D-, D+ in one row, so on one layer the second twin can only be reached by a track round the whole connector
/// (the Artix-7 board: D- 16 mm longer than D+, under the receptacle).  That one short link may hop under the other
/// line with two vias; the path from the connector to the chip still takes none.
double Router::viaBudget( const Conn& c, const Guide& gd )
{
    if( !gd.twinHop || gd.maxVias > 0 || !c.a || !c.b )
        return gd.maxVias;

    const std::string* ra = padNames.get( key3( c.a->p ) );
    const std::string* rb = padNames.get( key3( c.b->p ) );

    if( ra && rb && !ra->empty() && !rb->empty() && partOfName( *ra ) == partOfName( *rb ) )
        return 2;

    return gd.maxVias;
}

/// The width a net runs at where nothing narrows it: its plan's, else the one its impedance asks for, else its net
/// class's; and never less than IPC-2221 asks for the current the net is known to carry (the Constraint Manager's,
/// or pours.currents), at the outer copper's thickness and the allowed temperature rise.
double Router::ownWidth( const std::string& netKey )
{
    const NetPlan* plan = opts.planOf( netKey );

    if( plan && plan->width > 0 )
        return plan->width;

    if( const double zw = zWidth.value( netKey, 0 ) )
        return zw;

    const MNetclass nc = s.netclassOf( netKey );
    double          w = std::max( nc.hasTrack ? nc.track_width : s.trackWidth, s.minTrackWidth );

    if( const double* amps = opts.pours.currents.get( netKey ) )
    {
        if( *amps > 0 )
        {
            double thick = 0.035;

            for( const STACKUP_LAYER& sl : m.stackup.layers )
            {
                if( sl.copper && !m.copper.empty() && sl.name == m.copper[0] && sl.thickness > 0 && sl.thickness < 1 )
                    thick = sl.thickness;
            }

            const double rise = opts.pours.tempRise > 0 ? opts.pours.tempRise : 10;
            // to the hundredth of a millimetre above, and no wider than 3 mm: beyond that the net wants a pour
            w = std::max( w, std::min( 3.0, std::ceil( CM::Ipc2221Width( *amps, rise, thick, false ) * 100 - 1e-6 ) / 100 ) );
        }
    }

    return w;
}

/// The cluster a connection lies inside (both its pads belong to parts of one cluster), or "".
std::string Router::groupFor( const Conn& c )
{
    auto ref = [&]( const Pt& p ) { return partOfName( padNames.value( key3( p ) ) ); };
    const std::string* a = groupOf.get( ref( c.a->p ) );
    const std::string* b = groupOf.get( ref( c.b->p ) );
    return a && !a->empty() && b && *a == *b ? *a : std::string();
}

/// The plan's wishes for a net, resolved against this board.
Guide Router::guideFor( const std::string& netKey )
{
    static const NetPlan none;
    const NetPlan*       pp = opts.planOf( netKey );
    const NetPlan&       plan = pp ? *pp : none;
    const auto           rk = std::find( opts.order.begin(), opts.order.end(), netKey );
    Guide                g;

    if( !plan.layers.empty() )
    {
        g.hasAllowed = true;

        for( const std::string& nm : G.layers )
            g.allowed.push_back( std::find( plan.layers.begin(), plan.layers.end(), nm ) != plan.layers.end() );

        if( std::none_of( g.allowed.begin(), g.allowed.end(), []( uint8_t a ) { return a != 0; } ) )
        {
            g.hasAllowed = false;
            g.allowed.clear();
        }
    }

    // USB 2.0 data lines take no via unless the plan allows one: a via is a stub and an impedance step on a 90 ohm
    // pair (the person's rule)
    const bool usbData = !plan.maxVias && usualImpedance( netKey, true ) == 90 && Rx( netKey, R"(USB|(^|[\/_(])D[+\-PM]\)?$)" )
                         && !!pairName( netKey );
    g.allowVias = allowVias && !( plan.allowVias && !*plan.allowVias );
    g.maxVias = usbData ? 0 : !plan.maxVias ? INF : std::max( 0.0, *plan.maxVias );
    g.twinHop = usbData;

    for( const Box& b : plan.avoid )
    {
        if( const std::optional<CellBox> cb = cellBox( b ) )
            g.avoid.push_back( *cb );
    }

    for( const Box& b : plan.viaAvoid )
    {
        if( const std::optional<CellBox> cb = cellBox( b ) )
            g.viaAvoid.push_back( *cb );
    }

    g.rank = rk == opts.order.end() ? INF : (double) ( rk - opts.order.begin() );
    g.priority = plan.priority;
    return g;
}

/// A connection between two given points of a net, outside the run's own list (the trainer and tools use this).
ConnP Router::adhoc( const std::string& netKey, const Anchor& a, const Anchor& b )
{
    NetInfoP info = netOf( netKey );

    if( !info )
    {
        info = std::make_shared<NetInfo>();
        info->key = netKey;
        info->cls = classFor( netKey );
        info->clusters = 2;
        info->zoneCluster = -1;
        info->guide = guideFor( netKey );
        nets.push_back( info );
    }

    ConnP c = std::make_shared<Conn>();
    c->id = -1;
    c->net = netKey;
    c->cls = info->cls;
    c->a = std::make_shared<Anchor>( a );
    c->a->cluster = 0;
    c->b = std::make_shared<Anchor>( b );
    c->b->cluster = 1;
    c->len = jsHypot( a.p[0] - b.p[0], a.p[1] - b.p[1] );
    return c;
}

// ------------------------------------------------------------------ lifting a net's own copper out of its map
NetInfoP Router::netOf( const std::string& key ) const
{
    for( const NetInfoP& n : nets )
    {
        if( n->key == key )
            return n;
    }

    return nullptr;
}

void Router::lift( const NetInfo& net, int sign, RuleClassP cp )
{
    RuleClass& c = cp ? *cp : *net.cls;

    if( const std::vector<ObstacleP>* list = G.obstacles.get( net.key ) )
    {
        for( const ObstacleP& o : *list )
        {
            stampClass( G, c, *o, -sign, true );

            if( o->thru )   // a plated hole: a pad or via through every layer
            {
                const double ix = jsRound( ( ( *o->thru )[0] - G.ox ) / G.g ), iy = jsRound( ( ( *o->thru )[1] - G.oy ) / G.g );

                if( ix >= 0 && iy >= 0 && ix < G.W && iy < G.H )
                    G.thru[(int) iy * G.W + (int) ix] = sign > 0 ? 1 : 0;
            }
        }
    }

    for( const CellBox& b : net.guide.avoid )
    {
        for( std::vector<U16>* maps : { &c.full, &c.fixed, &c.vfull, &c.vfixed } )
        {
            for( U16& mp : *maps )
            {
                for( int iy = b[1]; iy <= b[3]; iy++ )
                {
                    for( int i = iy * G.W + b[0]; i <= iy * G.W + b[2]; i++ )
                        mp[i] += sign;
                }
            }
        }
    }

    for( const CellBox& b : net.guide.viaAvoid )
    {
        for( int iy = b[1]; iy <= b[3]; iy++ )
        {
            for( int i = iy * G.W + b[0]; i <= iy * G.W + b[2]; i++ )
                G.noVia[i] += sign;
        }
    }

    for( const ConnP& conn : net.conns )
    {
        if( conn->nodes )
        {
            for( const ObstacleP& o : conn->shapes )
                stampClass( G, c, *o, -sign, false );

            for( int gi : conn->viaCells )
                G.thru[gi] = sign > 0 ? 1 : 0;
        }
    }
}

void Router::place( const Conn& conn, int sign )
{
    for( auto& [key, c] : G.classes )
    {
        for( const ObstacleP& o : conn.shapes )
            stampClass( G, *c, *o, sign, false );
    }

    // A laid via keeps the hole-to-hole distance from any other via, of its own net too (KiCad's hole_to_hole check):
    // the cells round it are no place for a via's centre.  Its own cell stays open, so another route of the net may
    // share the via.  The cells are kept as counted, and given back as counted.
    if( sign > 0 )
    {
        std::vector<int> cells;

        if( holeGap > 0 )
        {
            for( int gi : conn.viaCells )
            {
                const double R = conn.cls->viaDrill / 2 + holeGap + maxViaDrill / 2;
                const int    n = (int) std::ceil( R / G.g ), cx = gi % G.W, cy = gi / G.W;

                for( int iy = std::max( 0, cy - n ); iy <= std::min( G.H - 1, cy + n ); iy++ )
                {
                    for( int ix = std::max( 0, cx - n ); ix <= std::min( G.W - 1, cx + n ); ix++ )
                    {
                        const double d = jsHypot( ix - cx, iy - cy ) * G.g;

                        if( d > 0 && d < R )
                        {
                            const int i = iy * G.W + ix;
                            G.noVia[i]++;
                            cells.push_back( i );
                        }
                    }
                }
            }
        }

        viaHoles[&conn].push_back( std::move( cells ) );
    }
    else
    {
        auto it = viaHoles.find( &conn );

        if( it != viaHoles.end() && !it->second.empty() )
        {
            for( int i : it->second.back() )
                G.noVia[i]--;

            it->second.pop_back();
        }
    }
}

Pt Router::mm( int ix, int iy ) const
{
    return { r6( G.ox + ix * G.g ), r6( G.oy + iy * G.g ) };
}

} // namespace AR
} // namespace ANALYSIS
