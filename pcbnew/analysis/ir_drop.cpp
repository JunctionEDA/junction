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

#include "ir_drop.h"

#include <algorithm>
#include <cmath>
#include <numeric>
#include <regex>
#include <unordered_map>
#include <unordered_set>

namespace ANALYSIS
{

static bool reMatch( const std::string& s, const char* re )
{
    return std::regex_search( s, std::regex( re, std::regex::icase ) );
}

static bool isPassive( const PHYS_FP& f )   { return reMatch( f.ref, R"(^(R|C|L|FB|D|LED|TP|JP|SJ|NT|F)\d)" ); }
static bool isConnector( const PHYS_FP& f ) { return reMatch( f.ref, R"(^(J|P|CN|X|BT|USB)\d)" ); }
static bool isChip( const PHYS_FP& f )      { return reMatch( f.ref, R"(^(U|IC|M|MOD|A|Q|PS|VR|REG)\d)" ); }

static const char* OUT_RE = R"(^(V?OUT\d*|VO\d*|OUTPUT|VREG|VDD_?OUT|LDO_?OUT|SW_?OUT|BUCK_?OUT|VSYS_?OUT|OUT[A-Z]?)$)";
static const char* REG_RE =
        R"(regulator|ldo|buck|boost|converter|dc.?dc|ams1117|ap2112|tlv7|tps\d|lm11|lm3|xc62|mcp17|rt9|me62|ht7|mp\d|sy8|aox|lt\d|ncp1|ap7|tlv1117|lp2985|lp5907|tlv755)";


static std::string joinRefs( const PHYSICS& m, const std::vector<int>& pads )
{
    std::vector<std::string> refs;

    for( int p : pads )
    {
        const std::string& r = m.footprints[m.pads[p].fp].ref;

        if( std::find( refs.begin(), refs.end(), r ) == refs.end() )
            refs.push_back( r );
    }

    std::string out;

    for( const std::string& r : refs )
        out += ( out.empty() ? "" : ", " ) + r;

    return out;
}


/// "U2" or "U2.5" (also "U2:5"): the part and the pad number, false when it is neither.
static bool parsePadRef( const std::string& s, std::string& aRef, std::string& aNum )
{
    std::smatch mm;
    std::string t = s;
    t.erase( 0, t.find_first_not_of( " \t" ) );
    t.erase( t.find_last_not_of( " \t" ) + 1 );

    if( !std::regex_match( t, mm, std::regex( R"(^([A-Za-z_]+\d+)(?:[.:](.+))?$)" ) ) )
        return false;

    aRef = mm[1].str();
    aNum = mm[2].matched ? mm[2].str() : std::string();
    return true;
}


static std::vector<int> findSources( const PHYSICS& m, const std::string& net, const std::vector<int>& pads,
                                     const IR_OPTIONS& o, std::string& why )
{
    std::vector<int> out;

    if( !o.source.empty() )
    {
        for( const std::string& w : o.source )
        {
            std::string ref, num;

            if( !parsePadRef( w, ref, num ) )
                throw ANALYSIS_ERROR( "\"" + w + "\" is not a part or pad: write U2 or U2.5." );

            size_t before = out.size();

            for( int p : pads )
            {
                if( m.footprints[m.pads[p].fp].ref == ref && ( num.empty() || m.pads[p].number == num ) )
                    out.push_back( p );
            }

            if( out.size() == before )
                throw ANALYSIS_ERROR( w + " has no pad on " + Bare( net ) + "." );
        }

        why = "as given";
        return out;
    }

    std::vector<int> outs, regOuts;

    for( int p : pads )
    {
        const PHYS_FP& f = m.footprints[m.pads[p].fp];

        if( isChip( f ) && std::regex_match( m.pads[p].pinFunction, std::regex( OUT_RE, std::regex::icase ) ) )
        {
            outs.push_back( p );

            if( reMatch( f.lib + " " + f.value, REG_RE ) )
                regOuts.push_back( p );
        }
    }

    if( !regOuts.empty() )
    {
        why = "the regulator's output (" + joinRefs( m, regOuts ) + ")";
        return regOuts;
    }

    if( !outs.empty() )
    {
        why = "the output pin of " + joinRefs( m, outs );
        return outs;
    }

    for( int p : pads )
    {
        if( isConnector( m.footprints[m.pads[p].fp] ) )
        {
            int fp = m.pads[p].fp;

            for( int q : pads )
            {
                if( m.pads[q].fp == fp )
                    out.push_back( q );
            }

            why = "the connector " + m.footprints[fp].ref + ", where the supply comes in";
            return out;
        }
    }

    throw ANALYSIS_ERROR( "Nothing on " + Bare( net )
                          + " looks like its source (a regulator's output pin or a connector). Give the source, for "
                            "example U2.5 or U2." );
}


/// IPC-2221: the width that carries aAmps for the rise, copper aTmm thick.
static double widthFor( double amps, double rise, double tmm, bool inner )
{
    double k = inner ? 0.024 : 0.048;
    double mil2 = std::pow( amps / ( k * std::pow( rise, 0.44 ) ), 1 / 0.725 );
    return mil2 * 0.0254 * 0.0254 / tmm;
}


IR_RESULT IrDrop( const PHYSICS& m, const IR_OPTIONS& o )
{
    if( o.net.empty() )
        throw ANALYSIS_ERROR( "Name the supply net to check, for example 3V3." );

    // the net as the board spells it
    std::string net;

    for( const PHYS_PAD& p : m.pads )
    {
        if( !p.net.empty() && ( p.net == o.net || Bare( p.net ) == Bare( o.net ) ) )
        {
            net = p.net;
            break;
        }
    }

    if( net.empty() )
    {
        for( const PHYS_TRACK& t : m.tracks )
        {
            if( !t.net.empty() && ( t.net == o.net || Bare( t.net ) == Bare( o.net ) ) )
            {
                net = t.net;
                break;
            }
        }
    }

    if( net.empty() )
        throw ANALYSIS_ERROR( "There is no net " + o.net + " on the board." );

    IR_RESULT res;
    const STACK& stack = m.stack;

    if( stack.assumed )
        res.assumed.push_back( "the stackup (none is set: " + stack.text + ")" );

    if( m.unfilledZones )
    {
        res.findings.push_back( { "zones.unfilled", "warning",
                                  std::to_string( m.unfilledZones )
                                          + ( m.unfilledZones > 1 ? " zones are" : " zone is" )
                                          + " not filled, so their copper is left out. Fill the zones and run it again.",
                                  "" } );
    }

    const double tc = o.tempC;
    const double rho = RhoCu( tc );
    const double sigma = 1 / rho;
    const double tp = o.plating > 0 ? o.plating : 0.025;
    const double rise = o.riseC > 0 ? o.riseC : 10;
    const double maxPct = o.maxDropPct > 0 ? o.maxDropPct : 3;
    double       volts = o.volts > 0 ? o.volts : VoltsOf( net );

    if( volts < 0 )
    {
        volts = IsGround( net ) ? 0 : 3.3;

        if( !IsGround( net ) )
            res.assumed.push_back( "3.3 V (the net's name does not say; give the voltage)" );
    }

    if( !IsSupply( net ) && !IsGround( net ) )
        res.notes.push_back( Bare( net ) + " is not named like a supply; it is solved all the same." );

    const int L = (int) m.copper.size();

    // ---- the net's copper
    std::vector<int> pads;

    for( size_t i = 0; i < m.pads.size(); i++ )
    {
        if( m.pads[i].net == net )
            pads.push_back( (int) i );
    }

    std::vector<const PHYS_TRACK*> tracks;
    std::vector<const PHYS_VIA*>   vias;
    std::vector<const PHYS_FILL*>  fills;

    for( const PHYS_TRACK& t : m.tracks )
    {
        if( t.net == net )
            tracks.push_back( &t );
    }

    for( const PHYS_VIA& v : m.vias )
    {
        if( v.net == net )
            vias.push_back( &v );
    }

    for( const PHYS_FILL& f : m.fills )
    {
        if( f.net == net )
            fills.push_back( &f );
    }

    std::string      srcWhy;
    std::vector<int> src = findSources( m, net, pads, o, srcWhy );
    std::set<int>    srcSet( src.begin(), src.end() );

    // the loads
    std::vector<std::pair<int, double>> loadPads;

    if( !o.loads.empty() )
    {
        for( const auto& [k, a] : o.loads )
        {
            if( !( a >= 0 ) )
                throw ANALYSIS_ERROR( "The load of " + k + " must be a current in amps." );

            std::string ref, num;

            if( !parsePadRef( k, ref, num ) )
                throw ANALYSIS_ERROR( "\"" + k + "\" is not a part or pad." );

            std::vector<int> hit;

            for( int p : pads )
            {
                if( m.footprints[m.pads[p].fp].ref == ref && ( num.empty() || m.pads[p].number == num )
                    && !srcSet.count( p ) )
                    hit.push_back( p );
            }

            if( hit.empty() )
                throw ANALYSIS_ERROR( k + " has no pad on " + Bare( net ) + "." );

            for( int p : hit )
                loadPads.emplace_back( p, a / hit.size() );
        }
    }
    else
    {
        std::set<std::string> srcRefs;

        for( int p : src )
            srcRefs.insert( m.footprints[m.pads[p].fp].ref );

        std::vector<int> cand;

        for( int p : pads )
        {
            const PHYS_FP& f = m.footprints[m.pads[p].fp];

            if( !srcSet.count( p ) && !srcRefs.count( f.ref ) && !isPassive( f ) && !isConnector( f ) )
                cand.push_back( p );
        }

        if( cand.empty() )
        {
            for( int p : pads )
            {
                const PHYS_FP& f = m.footprints[m.pads[p].fp];

                if( !srcSet.count( p ) && !srcRefs.count( f.ref ) && !reMatch( f.ref, R"(^(C|TP)\d)" ) )
                    cand.push_back( p );
            }
        }

        if( cand.empty() )
            throw ANALYSIS_ERROR( Bare( net )
                                  + " has no load to draw current: only its source and passives are on it. Give the "
                                    "loads, for example U1=0.2." );

        double total = o.current > 0 ? o.current : 1;

        if( !( o.current > 0 ) )
            res.assumed.push_back( Num( total ) + " A in all, shared by the " + std::to_string( cand.size() )
                                   + " load pins (give the loads or the current for the real figure)" );

        for( int p : cand )
            loadPads.emplace_back( p, total / cand.size() );
    }

    double current = 0;

    for( const auto& lp : loadPads )
        current += lp.second;

    // ---- the grid
    double bx0 = INFINITY, by0 = INFINITY, bx1 = -INFINITY, by1 = -INFINITY, area = 0;
    auto   grow = [&]( double x, double y, double r )
    {
        bx0 = std::min( bx0, x - r );
        by0 = std::min( by0, y - r );
        bx1 = std::max( bx1, x + r );
        by1 = std::max( by1, y + r );
    };

    for( const PHYS_FILL* f : fills )
    {
        for( const RING& r : f->rings )
        {
            double a = 0;

            for( size_t i = 0, j = r.size() - 1; i < r.size(); j = i++ )
            {
                a += ( r[j].x - r[i].x ) * ( r[j].y + r[i].y );
                grow( r[i].x, r[i].y, 0 );
            }

            area += std::abs( a / 2 );
        }
    }

    for( const PHYS_TRACK* t : tracks )
    {
        grow( t->x1, t->y1, t->w );
        grow( t->x2, t->y2, t->w );

        if( t->arc )
        {
            PT p = t->At( 0.5 );
            grow( p.x, p.y, t->w );
        }

        area += t->Length() * t->w;
    }

    for( int pi : pads )
    {
        const PHYS_PAD& p = m.pads[pi];
        grow( p.x, p.y, std::max( p.w, p.h ) );
        area += p.w * p.h * ( p.thruHole ? 2 : 1 );
    }

    for( const PHYS_VIA* v : vias )
    {
        grow( v->x, v->y, v->size );
        area += v->size * v->size;
    }

    if( !std::isfinite( bx0 ) )
        throw ANALYSIS_ERROR( Bare( net ) + " has no copper." );

    double h = o.cell > 0 ? o.cell : std::max( 0.05, std::min( 0.5, std::sqrt( area / 150000 ) ) );
    h = std::round( h * 200 ) / 200;

    if( h <= 0 )
        h = 0.05;

    GRID g;
    g.x0 = bx0 - h;
    g.y0 = by0 - h;
    g.h = h;
    g.nx = (int) std::ceil( ( bx1 - bx0 ) / h ) + 2;
    g.ny = (int) std::ceil( ( by1 - by0 ) / h ) + 2;

    if( (double) g.nx * g.ny * L > 40e6 )
        throw ANALYSIS_ERROR( "The net spans " + Num( R2( bx1 - bx0 ) ) + " x " + Num( R2( by1 - by0 ) ) + " mm: too large for "
                              + Num( h ) + " mm cells. Give a larger cell." );

    const int NX = g.nx * S, NY = g.ny * S;
    const int ncell = g.nx * g.ny;

    std::vector<double> thick( L );

    for( int li = 0; li < L; li++ )
    {
        const CU_LAYER* c = stack.Cu( m.copper[li].name );
        thick[li] = ( c ? c->t : 0.035 ) * 1e-3;   // m
    }

    std::vector<std::vector<float>> cover( L );

    struct THIN
    {
        const PHYS_TRACK* t;
        int               li;
    };

    std::vector<THIN> thin;

    for( int li = 0; li < L; li++ )
    {
        std::vector<uint8_t> bits( (size_t) NX * NY, 0 );

        for( const PHYS_FILL* f : fills )
        {
            if( f->li == li )
                RasterRings( f->rings, g, bits );
        }

        for( int pi : pads )
        {
            const RINGS& polys = m.PadRings( pi, li );

            if( !polys.empty() )
                RasterRings( polys, g, bits );
        }

        for( const PHYS_VIA* v : vias )
        {
            if( std::find( v->layers.begin(), v->layers.end(), li ) != v->layers.end() )
                RasterRings( { Circle( v->x, v->y, v->size / 2, 0.005 ) }, g, bits );
        }

        for( const PHYS_TRACK* t : tracks )
        {
            if( t->li != li )
                continue;

            if( t->w < 4 * h )
            {
                thin.push_back( { t, li } );
                continue;
            }

            if( !t->arc )
            {
                RasterRings( { Stadium( t->x1, t->y1, t->x2, t->y2, t->w ) }, g, bits );
            }
            else
            {
                const int n = 24;
                PT        p = t->At( 0 );

                for( int i = 1; i <= n; i++ )
                {
                    PT q = t->At( (double) i / n );
                    RasterRings( { Stadium( p.x, p.y, q.x, q.y, t->w ) }, g, bits );
                    p = q;
                }
            }
        }

        std::vector<float> cov( ncell, 0.f );

        for( int j = 0; j < NY; j++ )
        {
            int cj = ( j / S ) * g.nx;
            size_t row = (size_t) j * NX;

            for( int i = 0; i < NX; i++ )
            {
                if( bits[row + i] )
                    cov[cj + i / S] += 1.f / ( S * S );
            }
        }

        cover[li] = std::move( cov );
    }

    // ---- nodes: covered cells, then the joints of narrow tracks that are not on covered copper
    std::vector<std::vector<int>> nodeOf( L, std::vector<int>( ncell, -1 ) );
    int                           nn = 0;
    std::vector<int>              nodeLayer, nodeCell;
    std::vector<double>           nodeX, nodeY;

    auto addNode = [&]( int li, int c, double x, double y )
    {
        nodeLayer.push_back( li );
        nodeCell.push_back( c );
        nodeX.push_back( x );
        nodeY.push_back( y );
        return nn++;
    };

    for( int li = 0; li < L; li++ )
    {
        for( int c = 0; c < ncell; c++ )
        {
            if( cover[li][c] > 1e-6 )
                nodeOf[li][c] = addNode( li, c, g.x0 + ( c % g.nx + 0.5 ) * h, g.y0 + ( c / g.nx + 0.5 ) * h );
        }
    }

    // copper's conductivity where it is, relative to tempC's (1 everywhere unless the temperature is given)
    double cuMax = -INFINITY;
    auto   rel = [&]( int li, double x, double y ) -> double
    {
        if( !o.tempAt )
            return 1;

        double t = o.tempAt( li, x, y );

        if( !std::isfinite( t ) )
            return 1;

        cuMax = std::max( cuMax, t );
        return rho / RhoCu( t );
    };

    std::vector<std::vector<float>> relCell( L, std::vector<float>( ncell, 1.f ) );

    if( o.tempAt )
    {
        for( int li = 0; li < L; li++ )
        {
            for( int c = 0; c < ncell; c++ )
            {
                if( cover[li][c] > 1e-6 )
                    relCell[li][c] = (float) rel( li, g.x0 + ( c % g.nx + 0.5 ) * h, g.y0 + ( c / g.nx + 0.5 ) * h );
            }
        }
    }

    auto cellAt = [&]( double x, double y ) -> int
    {
        int i = (int) std::floor( ( x - g.x0 ) / h ), j = (int) std::floor( ( y - g.y0 ) / h );
        return i < 0 || j < 0 || i >= g.nx || j >= g.ny ? -1 : j * g.nx + i;
    };

    auto covered = [&]( int li, double x, double y ) -> int
    {
        int c = cellAt( x, y );
        return c >= 0 && cover[li][c] >= 0.5 ? nodeOf[li][c] : -1;
    };

    auto anyNode = [&]( int li, double x, double y ) -> int
    {
        int c = cellAt( x, y );

        if( c < 0 )
            return -1;

        if( nodeOf[li][c] >= 0 && cover[li][c] >= 0.25 )
            return nodeOf[li][c];

        // the best covered cell next to it
        int   i = c % g.nx, j = c / g.nx, best = -1;
        float bc = 0;

        for( int dj = -1; dj <= 1; dj++ )
        {
            for( int di = -1; di <= 1; di++ )
            {
                int ii = i + di, jj = j + dj;

                if( ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny )
                    continue;

                int cc = jj * g.nx + ii;

                if( cover[li][cc] > bc )
                {
                    bc = cover[li][cc];
                    best = nodeOf[li][cc];
                }
            }
        }

        return bc >= 0.25 ? best : -1;
    };

    auto jointKey = [&]( int li, double x, double y )
    {
        return std::to_string( li ) + "|" + std::to_string( std::lround( x * 1000 ) ) + "|"
               + std::to_string( std::lround( y * 1000 ) );
    };

    std::unordered_map<std::string, int> joints;
    std::vector<std::tuple<int, double, double>> jointXY;

    auto jointAt = [&]( int li, double x, double y ) -> int
    {
        int n = anyNode( li, x, y );

        if( n >= 0 )
            return n;

        std::string key = jointKey( li, x, y );
        auto        it = joints.find( key );

        if( it != joints.end() )
            return it->second;

        int id = addNode( li, -1, x, y );
        joints[key] = id;
        jointXY.emplace_back( id, x, y );
        return id;
    };

    // ---- conductances
    std::vector<int>    ea, eb;
    std::vector<double> eg;
    std::unordered_set<int> alongTrack;   // the edges that are narrow tracks: their heat is spread along them

    auto edge = [&]( int a, int b, double gg ) -> int
    {
        if( a < 0 || b < 0 || a == b || !( gg > 0 ) )
            return -1;

        ea.push_back( a );
        eb.push_back( b );
        eg.push_back( gg );
        return (int) ea.size() - 1;
    };

    for( int li = 0; li < L; li++ )
    {
        const std::vector<float>& cov = cover[li];
        const std::vector<int>&   no = nodeOf[li];
        const std::vector<float>& rc = relCell[li];
        double                    gs = sigma * thick[li];

        for( int j = 0; j < g.ny; j++ )
        {
            for( int i = 0; i < g.nx; i++ )
            {
                int c = j * g.nx + i;

                if( no[c] < 0 )
                    continue;

                if( i + 1 < g.nx && no[c + 1] >= 0 )
                    edge( no[c], no[c + 1], gs * std::min( cov[c], cov[c + 1] ) * 2 / ( 1 / rc[c] + 1 / rc[c + 1] ) );

                if( j + 1 < g.ny && no[c + g.nx] >= 0 )
                    edge( no[c], no[c + g.nx],
                          gs * std::min( cov[c], cov[c + g.nx] ) * 2 / ( 1 / rc[c] + 1 / rc[c + g.nx] ) );
            }
        }
    }

    // narrow tracks: the pieces that are not over the net's copper on their layer, split where another track's end,
    // a via or a pad of the net lands on them
    std::map<int, std::vector<std::array<double, 3>>> ends;

    for( const THIN& th : thin )
    {
        ends[th.li].push_back( { th.t->x1, th.t->y1, 0 } );
        ends[th.li].push_back( { th.t->x2, th.t->y2, 0 } );
    }

    for( const PHYS_VIA* v : vias )
    {
        for( int li : v->layers )
            ends[li].push_back( { v->x, v->y, v->size / 2 } );
    }

    for( int pi : pads )
    {
        const PHYS_PAD& p = m.pads[pi];

        for( int li = 0; li < L; li++ )
        {
            if( p.on[li] )
                ends[li].push_back( { p.x, p.y, std::min( p.w, p.h ) / 2 } );
        }
    }

    struct TIE
    {
        int li;
        PT  a, b;
    };

    std::vector<TIE> ties;

    struct TRACK_ROW
    {
        const PHYS_TRACK* t;
        int               li, a, b;
        double            gg, len;
        PT                p1, p2;
    };

    std::vector<TRACK_ROW> trackRows;

    for( const THIN& th : thin )
    {
        const PHYS_TRACK* t = th.t;
        const int         li = th.li;
        double            len = t->Length();

        if( len < 1e-6 )
            continue;

        std::set<double> cuts = { 0.0, 1.0 };

        for( const auto& p : ends[li] )
        {
            double u, d;
            PT     q;
            t->Nearest( p[0], p[1], u, q, d );

            if( u * len <= 1e-3 || ( 1 - u ) * len <= 1e-3 || d > t->w / 2 + p[2] + 1e-3 )
                continue;

            cuts.insert( u );

            if( d > 1e-3 )
                ties.push_back( { li, q, { p[0], p[1] } } );
        }

        std::vector<double> us( cuts.begin(), cuts.end() );

        for( size_t k = 0; k + 1 < us.size(); k++ )
        {
            double u0 = us[k], u1 = us[k + 1];
            double seg = ( u1 - u0 ) * len;
            int    n = std::max( 2, (int) std::ceil( seg / ( h / 2 ) ) );
            bool   inRun = false;
            double runStart = 0;

            auto finish = [&]( double ua, double ub )
            {
                PT     pa = t->At( ua ), pb = t->At( ub );
                double l = ( ub - ua ) * len;

                if( l < 1e-6 )
                    return;

                int    a = jointAt( li, pa.x, pa.y ), b = jointAt( li, pb.x, pb.y );
                double gg = sigma * thick[li] * ( t->w * 1e-3 ) / ( l * 1e-3 )
                            * rel( li, ( pa.x + pb.x ) / 2, ( pa.y + pb.y ) / 2 );
                int    e = edge( a, b, gg );

                if( e >= 0 )
                    alongTrack.insert( e );

                trackRows.push_back( { t, li, a, b, gg, l, pa, pb } );
            };

            for( int s = 0; s <= n; s++ )
            {
                double u = u0 + ( u1 - u0 ) * s / n;
                PT     p = t->At( u );
                bool   onCu = covered( li, p.x, p.y ) >= 0;

                if( !onCu && !inRun )
                {
                    runStart = s == 0 ? u : u0 + ( u1 - u0 ) * ( s - 0.5 ) / n;
                    inRun = true;
                }

                if( ( onCu || s == n ) && inRun )
                {
                    finish( runStart, onCu ? u0 + ( u1 - u0 ) * ( s - 0.5 ) / n : u );
                    inRun = false;
                }
            }
        }
    }

    // barrels: vias and plated holes, between each pair of adjacent layers they pass
    std::vector<double> zMid( L );

    for( int li = 0; li < L; li++ )
    {
        const CU_LAYER* c = stack.Cu( m.copper[li].name );
        zMid[li] = c ? c->z + c->t / 2 : 0;
    }

    // the cells where current enters or leaves through a pin or a via barrel: it spreads out radially there, so the
    // peak density is looked for away from them
    std::unordered_set<int> crowd;

    auto barrelNode = [&]( int li, double x, double y, double r ) -> int
    {
        double           reachR = std::max( r, 0.75 * h );
        std::vector<int> cells;
        int              i0 = (int) std::floor( ( x - reachR - g.x0 ) / h ), i1 = (int) std::floor( ( x + reachR - g.x0 ) / h );
        int              j0 = (int) std::floor( ( y - reachR - g.y0 ) / h ), j1 = (int) std::floor( ( y + reachR - g.y0 ) / h );

        for( int j = std::max( 0, j0 ); j <= std::min( g.ny - 1, j1 ); j++ )
        {
            for( int i = std::max( 0, i0 ); i <= std::min( g.nx - 1, i1 ); i++ )
            {
                int c = j * g.nx + i;

                if( nodeOf[li][c] < 0 )
                    continue;

                double cx = g.x0 + ( i + 0.5 ) * h, cy = g.y0 + ( j + 0.5 ) * h;

                if( std::hypot( cx - x, cy - y ) <= reachR )
                    cells.push_back( c );
            }
        }

        if( cells.empty() )
            return jointAt( li, x, y );

        int    id = addNode( li, -1, x, y );
        double gs = sigma * thick[li];

        for( int c : cells )
        {
            edge( id, nodeOf[li][c], gs * 20 * std::max( cover[li][c], 0.05f ) );
            crowd.insert( nodeOf[li][c] );
        }

        auto jk = joints.find( jointKey( li, x, y ) );

        if( jk != joints.end() )
            edge( id, jk->second, gs * 20 );

        return id;
    };

    struct BARREL_ROW
    {
        double x, y, drill;
        int    a, b;
        double gg;
    };

    std::vector<BARREL_ROW> barrelRows;

    struct HOLE
    {
        double           x, y, drill;
        std::vector<int> span;
    };

    std::vector<HOLE> holes;

    for( const PHYS_VIA* v : vias )
        holes.push_back( { v->x, v->y, v->drill, v->layers } );

    for( int pi : pads )
    {
        const PHYS_PAD& p = m.pads[pi];

        if( p.thruHole && p.drill > 0 )
        {
            HOLE ho{ p.x, p.y, p.drill, {} };

            for( int li = 0; li < L; li++ )
                ho.span.push_back( li );

            holes.push_back( ho );
        }
    }

    for( const HOLE& ho : holes )
    {
        double barArea = M_PI * ( ho.drill + tp ) * tp * 1e-6;   // m2
        int    prev = -1, prevLi = -1;

        for( int li : ho.span )
        {
            int n = barrelNode( li, ho.x, ho.y, ho.drill / 2 + tp );

            if( prev >= 0 )
            {
                double len = std::abs( zMid[li] - zMid[prevLi] ) * 1e-3;
                double gg = sigma * barArea / std::max( len, 1e-6 ) * ( rel( li, ho.x, ho.y ) + rel( prevLi, ho.x, ho.y ) ) / 2;
                edge( prev, n, gg );
                barrelRows.push_back( { ho.x, ho.y, ho.drill, prev, n, gg } );
            }

            prev = n;
            prevLi = li;
        }
    }

    for( const TIE& tie : ties )
        edge( jointAt( tie.li, tie.a.x, tie.a.y ), jointAt( tie.li, tie.b.x, tie.b.y ), sigma * thick[tie.li] * 20 );

    // ---- sources and loads on their nodes
    auto padNodes = [&]( int pi ) -> std::vector<std::pair<int, double>>
    {
        const PHYS_PAD&     p = m.pads[pi];
        std::map<int, double> out;

        for( int li = 0; li < L; li++ )
        {
            if( !p.on[li] )
                continue;

            const RINGS& polys = m.PadRings( pi, li );

            if( polys.empty() )
                continue;

            double x0 = INFINITY, y0 = INFINITY, x1 = -INFINITY, y1 = -INFINITY;

            for( const RING& r : polys )
            {
                for( const PT& q : r )
                {
                    x0 = std::min( x0, q.x );
                    y0 = std::min( y0, q.y );
                    x1 = std::max( x1, q.x );
                    y1 = std::max( y1, q.y );
                }
            }

            int i0 = std::max( 0, (int) std::floor( ( x0 - g.x0 ) / h ) ), i1 = std::min( g.nx - 1, (int) std::floor( ( x1 - g.x0 ) / h ) );
            int j0 = std::max( 0, (int) std::floor( ( y0 - g.y0 ) / h ) ), j1 = std::min( g.ny - 1, (int) std::floor( ( y1 - g.y0 ) / h ) );

            if( i1 < i0 || j1 < j0 )
                continue;

            // the pad alone, on the cells round it
            GRID lg;
            lg.x0 = g.x0 + i0 * h;
            lg.y0 = g.y0 + j0 * h;
            lg.h = h;
            lg.nx = i1 - i0 + 1;
            lg.ny = j1 - j0 + 1;
            const int LNX = lg.nx * S;
            std::vector<uint8_t> bits( (size_t) LNX * lg.ny * S, 0 );
            RasterRings( polys, lg, bits );

            for( int j = 0; j < lg.ny; j++ )
            {
                for( int i = 0; i < lg.nx; i++ )
                {
                    int k = 0;

                    for( int sj = 0; sj < S; sj++ )
                        for( int si = 0; si < S; si++ )
                            k += bits[(size_t) ( j * S + sj ) * LNX + i * S + si];

                    int node = nodeOf[li][( j0 + j ) * g.nx + i0 + i];

                    if( k && node >= 0 )
                        out[node] += k;
                }
            }

            if( !p.thruHole )
                break;   // a surface pad sits on its own layer only
        }

        if( out.empty() )
        {
            int li = 0;

            for( int l = 0; l < L; l++ )
            {
                if( p.on[l] )
                {
                    li = l;
                    break;
                }
            }

            out[jointAt( li, p.x, p.y )] = 1;
        }

        double tot = 0;

        for( const auto& [n, w] : out )
            tot += w;

        std::vector<std::pair<int, double>> v;

        for( const auto& [n, w] : out )
            v.emplace_back( n, w / tot );

        return v;
    };

    // a narrow track's joint inside a pad of the net is on the pad, however few cells the pad covers at this size
    for( int pi : pads )
    {
        const PHYS_PAD& p = m.pads[pi];
        double          r = std::max( p.w, p.h );

        for( int li = 0; li < L; li++ )
        {
            if( !p.on[li] )
                continue;

            bool                                mineSet = false;
            std::vector<std::pair<int, double>> mine;

            for( const auto& [id, x, y] : jointXY )
            {
                if( nodeLayer[id] != li || std::abs( x - p.x ) > r || std::abs( y - p.y ) > r )
                    continue;

                if( std::hypot( x - p.x, y - p.y ) > 0.01 && !InRings( m.PadRings( pi, li ), x, y ) )
                    continue;

                if( !mineSet )
                {
                    for( const auto& nw : padNodes( pi ) )
                    {
                        if( nodeLayer[nw.first] == li )
                            mine.push_back( nw );
                    }

                    mineSet = true;
                }

                for( const auto& [n, w] : mine )
                {
                    if( n != id )
                        edge( id, n, sigma * thick[li] * 20 * std::max( w, 0.05 ) );
                }
            }
        }
    }

    std::vector<uint8_t> fixed( nn, 0 );

    for( int p : src )
    {
        for( const auto& nw : padNodes( p ) )
        {
            fixed[nw.first] = 1;
            crowd.insert( nw.first );
        }
    }

    std::vector<double> inject( nn, 0 );
    std::vector<std::vector<std::pair<int, double>>> loadNodes;

    for( const auto& [p, amps] : loadPads )
    {
        auto ns = padNodes( p );

        for( const auto& [n, w] : ns )
        {
            inject[n] += amps * w;
            crowd.insert( n );
        }

        loadNodes.push_back( ns );
    }

    // ---- connectivity from the source
    const int        N = nn;
    std::vector<int> deg( N, 0 );

    for( size_t k = 0; k < ea.size(); k++ )
    {
        deg[ea[k]]++;
        deg[eb[k]]++;
    }

    std::vector<int> start( N + 1, 0 );

    for( int i = 0; i < N; i++ )
        start[i + 1] = start[i] + deg[i];

    std::vector<int>    adj( start[N] );
    std::vector<double> adjG( start[N] );
    std::vector<int>    fillp( start.begin(), start.begin() + N );

    for( size_t k = 0; k < ea.size(); k++ )
    {
        int a = ea[k], b = eb[k];
        adj[fillp[a]] = b;
        adjG[fillp[a]++] = eg[k];
        adj[fillp[b]] = a;
        adjG[fillp[b]++] = eg[k];
    }

    std::vector<uint8_t> reach( N, 0 );
    std::vector<int>     queue;

    for( int i = 0; i < N; i++ )
    {
        if( fixed[i] )
        {
            reach[i] = 1;
            queue.push_back( i );
        }
    }

    if( queue.empty() )
        throw ANALYSIS_ERROR( "The source pads have no copper." );

    for( size_t q = 0; q < queue.size(); q++ )
    {
        int a = queue[q];

        for( int k = start[a]; k < start[a + 1]; k++ )
        {
            int b = adj[k];

            if( !reach[b] )
            {
                reach[b] = 1;
                queue.push_back( b );
            }
        }
    }

    const PHYSICS& mm_ = m;
    auto           padName = [&]( int pi ) { return mm_.pads[pi].Name( mm_ ); };

    std::vector<bool> cut( loadPads.size(), false );

    for( size_t i = 0; i < loadPads.size(); i++ )
    {
        bool any = false;

        for( const auto& nw : loadNodes[i] )
            any = any || reach[nw.first];

        if( !any )
        {
            const PHYS_PAD& p = m.pads[loadPads[i].first];
            FINDING         f{ "ir.island", "error",
                       padName( loadPads[i].first ) + " is not joined to the source by " + Bare( net )
                               + "'s copper (an unrouted connection or an island of pour). Route it before judging "
                                 "the drop.",
                       "" };
            f.hasAt = true;
            f.at = { R2( p.x ), R2( p.y ) };
            res.findings.push_back( f );
            cut[i] = true;

            for( const auto& nw : loadNodes[i] )
                inject[nw.first] = 0;
        }
    }

    // ---- unknowns: the reached nodes that are not held
    std::vector<int> uid( N, -1 );
    int              U = 0;

    for( int i = 0; i < N; i++ )
    {
        if( reach[i] && !fixed[i] )
            uid[i] = U++;
    }

    // CSR of the reduced system (held nodes are at zero drop: they only add to the diagonal)
    std::vector<int> rs( U + 1, 0 );

    for( int i = 0; i < N; i++ )
    {
        if( uid[i] < 0 )
            continue;

        int c = 1;

        for( int k = start[i]; k < start[i + 1]; k++ )
        {
            if( uid[adj[k]] >= 0 )
                c++;
        }

        rs[uid[i] + 1] = c;
    }

    for( int i = 0; i < U; i++ )
        rs[i + 1] += rs[i];

    std::vector<int>    ci( rs[U] );
    std::vector<double> cv( rs[U] ), diag( U ), b( U );
    std::vector<std::pair<int, double>> row;

    for( int i = 0; i < N; i++ )
    {
        int r = uid[i];

        if( r < 0 )
            continue;

        int    p = rs[r];
        double d = 0;
        row.clear();

        for( int k = start[i]; k < start[i + 1]; k++ )
        {
            d += adjG[k];
            int c = uid[adj[k]];

            if( c >= 0 )
                row.emplace_back( c, -adjG[k] );
        }

        row.emplace_back( r, d );
        std::sort( row.begin(), row.end(), []( const auto& x, const auto& y ) { return x.first < y.first; } );

        for( const auto& [c, v] : row )
        {
            ci[p] = c;
            cv[p++] = v;

            if( c == r )
                diag[r] = v;
        }

        b[r] = inject[i];
    }

    std::vector<double> x( U, 0 );
    PCG_RESULT          sol = Pcg( rs, ci, cv, diag, b, x );
    std::vector<double> drop( N, 0 );

    for( int i = 0; i < N; i++ )
    {
        if( uid[i] >= 0 )
            drop[i] = x[uid[i]];
    }

    // ---- answers
    for( size_t i = 0; i < loadPads.size(); i++ )
    {
        const PHYS_PAD& p = m.pads[loadPads[i].first];
        IR_LOAD         l;
        l.pad = padName( loadPads[i].first );
        l.ref = m.footprints[p.fp].ref;
        l.amps = loadPads[i].second;
        l.at = { R2( p.x ), R2( p.y ) };

        double ws = 0, ds = 0;

        for( const auto& [n, w] : loadNodes[i] )
        {
            if( reach[n] )
            {
                ds += drop[n] * w;
                ws += w;
            }
        }

        if( cut[i] || ws <= 0 )
        {
            l.volts = 0;
        }
        else
        {
            double d = ds / ws;
            l.amps = R3( l.amps );
            l.volts = R3( volts - d );
            l.dropMv = R2( d * 1000 );
            l.dropPct = volts ? R2( 100 * d / volts ) : 0;
        }

        res.loads.push_back( l );
    }

    for( size_t i = 0; i < res.loads.size(); i++ )
    {
        if( std::isfinite( res.loads[i].dropMv )
            && ( res.worst < 0 || res.loads[i].dropMv > res.loads[res.worst].dropMv ) )
            res.worst = (int) i;
    }

    // Joule heat: g dV^2 on every resistor, half at each end (a narrow track's along its length, below)
    double power = 0;
    std::vector<std::vector<float>> heatCell( L, std::vector<float>( ncell, 0.f ) );
    std::map<std::string, size_t>   pts;

    auto heatAt = [&]( int n, double w )
    {
        int c = nodeCell[n], li = nodeLayer[n];

        if( c >= 0 )
        {
            heatCell[li][c] += (float) w;
            return;
        }

        std::string key = std::to_string( li ) + "|" + std::to_string( std::lround( nodeX[n] * 100 ) ) + "|"
                          + std::to_string( std::lround( nodeY[n] * 100 ) );
        auto it = pts.find( key );

        if( it != pts.end() )
            res.heatPoints[it->second].w += w;
        else
        {
            pts[key] = res.heatPoints.size();
            res.heatPoints.push_back( { li, R3( nodeX[n] ), R3( nodeY[n] ), w } );
        }
    };

    for( size_t k = 0; k < ea.size(); k++ )
    {
        double dv = drop[ea[k]] - drop[eb[k]];
        double p = eg[k] * dv * dv;
        power += p;

        if( p > 0 && !alongTrack.count( (int) k ) )
        {
            heatAt( ea[k], p / 2 );
            heatAt( eb[k], p / 2 );
        }
    }

    // current density per cell: the edge currents through it, over the copper's cross-section
    auto anyTrackRow = [&]( int li )
    {
        for( const TRACK_ROW& r : trackRows )
        {
            if( r.li == li && reach[r.a] )
                return true;
        }

        return false;
    };

    for( int li = 0; li < L; li++ )
    {
        const std::vector<int>&   no = nodeOf[li];
        const std::vector<float>& cov = cover[li];
        LAYER_MAP                 dm, jm, hm;
        dm.layer = jm.layer = hm.layer = m.copper[li].name;
        dm.x0 = jm.x0 = hm.x0 = g.x0;
        dm.y0 = jm.y0 = hm.y0 = g.y0;
        dm.h = jm.h = hm.h = h;
        dm.nx = jm.nx = hm.nx = g.nx;
        dm.ny = jm.ny = hm.ny = g.ny;
        dm.v.assign( ncell, NAN );
        jm.v.assign( ncell, NAN );
        hm.v = heatCell[li];
        bool         any = false;
        const double gs = sigma * thick[li];
        const double tmm = thick[li] * 1e3;

        for( int j = 0; j < g.ny; j++ )
        {
            for( int i = 0; i < g.nx; i++ )
            {
                int c = j * g.nx + i, n = no[c];

                if( n < 0 || !reach[n] )
                    continue;

                any = true;
                dm.v[c] = (float) ( drop[n] * 1000 );

                // the current density through each face of the cell, A/mm2
                auto face = [&]( int cc, bool ok, double& out ) -> bool
                {
                    if( ok && no[cc] >= 0 && reach[no[cc]] )
                    {
                        out = gs * ( drop[no[cc]] - drop[n] ) / ( h * tmm );
                        return true;
                    }

                    return false;
                };

                auto comp = [&]( int cm, bool okm, int cp, bool okp ) -> double
                {
                    double mv = 0, pv = 0;
                    bool   hm_ = face( cm, okm, mv ), hp = face( cp, okp, pv );

                    if( hm_ && hp )
                        return ( pv - mv ) / 2;

                    if( hp )
                        return pv;

                    if( hm_ )
                        return -mv;

                    return 0;
                };

                double jx = comp( c - 1, i > 0, c + 1, i + 1 < g.nx );
                double jy = comp( c - g.nx, j > 0, c + g.nx, j + 1 < g.ny );
                double jj = std::hypot( jx, jy );
                jm.v[c] = (float) jj;

                auto near_ = [&]( int cc, bool ok ) { return ok && no[cc] >= 0 && crowd.count( no[cc] ); };

                if( cov[c] >= 0.75 && !crowd.count( n ) && !near_( c - 1, i > 0 ) && !near_( c + 1, i + 1 < g.nx )
                    && !near_( c - g.nx, j > 0 ) && !near_( c + g.nx, j + 1 < g.ny )
                    && ( !res.hasPeak || jj > res.peakAmm2 ) )
                {
                    res.hasPeak = true;
                    res.peakAmm2 = jj;
                    res.peakAperMm = jj * tmm;
                    res.peakAt = { R2( g.x0 + ( i + 0.5 ) * h ), R2( g.y0 + ( j + 0.5 ) * h ) };
                    res.peakLayer = m.copper[li].name;
                }
            }
        }

        if( any || anyTrackRow( li ) )
        {
            res.drop.push_back( std::move( dm ) );
            res.density.push_back( std::move( jm ) );
            res.heat.push_back( std::move( hm ) );
        }
    }

    auto inner = [&]( int li ) { return li > 0 && li < L - 1; };

    for( const TRACK_ROW& r : trackRows )
    {
        if( !reach[r.a] || !reach[r.b] )
            continue;

        double I = std::abs( r.gg * ( drop[r.a] - drop[r.b] ) );
        res.segments.push_back( { m.copper[r.li].name, r.li, R3( r.p1.x ), R3( r.p1.y ), R3( r.p2.x ), R3( r.p2.y ),
                                  r.t->w, drop[r.a] * 1000, drop[r.b] * 1000, I / ( r.t->w * thick[r.li] * 1e3 ),
                                  I * I / r.gg } );

        if( I < 1e-6 )
            continue;

        double   xs = r.t->w * ( thick[r.li] * 1e3 );
        double   lim = Ipc2221Amps( xs, rise, inner( r.li ) );
        PT       mid = r.t->At( 0.5 );
        IR_TRACK t;
        t.at = { R2( mid.x ), R2( mid.y ) };
        t.layer = m.copper[r.li].name;
        t.width = R3( r.t->w );
        t.length = R2( r.len );
        t.amps = R3( I );
        t.jAmm2 = R2( I / xs );
        t.limitA = R3( lim );
        t.over = I > lim;
        t.dropMv = R2( std::abs( drop[r.a] - drop[r.b] ) * 1000 );
        res.tracks.push_back( t );
    }

    std::stable_sort( res.tracks.begin(), res.tracks.end(), []( const IR_TRACK& p, const IR_TRACK& q )
                      { return q.amps / q.limitA < p.amps / p.limitA; } );

    std::map<std::string, IR_VIA> viaMap;
    std::vector<std::string>      viaOrder;

    for( const BARREL_ROW& r : barrelRows )
    {
        if( !reach[r.a] || !reach[r.b] )
            continue;

        double      I = std::abs( r.gg * ( drop[r.a] - drop[r.b] ) );
        std::string key = Num( R3( r.x ) ) + "|" + Num( R3( r.y ) );
        // IPC-2221 on the barrel's copper
        double lim2 = Ipc2221Amps( M_PI * ( r.drill + tp ) * tp, rise, false );
        auto   it = viaMap.find( key );

        if( it == viaMap.end() || I > it->second.amps )
        {
            if( it == viaMap.end() )
                viaOrder.push_back( key );

            viaMap[key] = { { R2( r.x ), R2( r.y ) }, R3( I ), R2( lim2 ), r.drill, I > lim2 };
        }
    }

    for( const std::string& k : viaOrder )
    {
        if( viaMap[k].amps > 1e-4 )
            res.vias.push_back( viaMap[k] );
    }

    std::stable_sort( res.vias.begin(), res.vias.end(), []( const IR_VIA& p, const IR_VIA& q )
                      { return q.amps / q.limitA < p.amps / p.limitA; } );

    // ---- verdict
    if( const IR_LOAD* w = res.Worst() )
    {
        FINDING f;
        f.hasAt = true;
        f.at = w->at;

        if( w->dropPct > maxPct )
        {
            f.rule = "ir.drop";
            f.level = "error";
            f.text = w->pad + " sees " + Num( w->volts ) + " V: " + Num( w->dropMv, 2 ) + " mV (" + Num( w->dropPct, 2 )
                     + " %) below the source, more than the " + Num( maxPct ) + " % allowed. Widen the copper between them "
                     "(a pour instead of a track, more vias between layers) or move the load closer to the source.";
            res.findings.push_back( f );
        }
        else if( w->dropPct > maxPct / 2 )
        {
            f.rule = "ir.drop";
            f.level = "warning";
            f.text = w->pad + " drops " + Num( w->dropMv, 2 ) + " mV (" + Num( w->dropPct, 2 ) + " %), over half the "
                     + Num( maxPct ) + " % allowed.";
            res.findings.push_back( f );
        }
    }

    int shown = 0;

    for( const IR_TRACK& t : res.tracks )
    {
        if( !t.over || shown >= 8 )
            continue;

        shown++;
        int     li = m.LayerIndex( t.layer );
        double  wNeed = std::ceil( widthFor( t.amps, rise, thick[li] * 1e3, inner( li ) ) * 20 ) / 20;
        FINDING f{ "ir.track", "error",
                   "The " + Num( t.width ) + " mm track on " + t.layer + " near (" + Num( t.at.x, 2 ) + ", " + Num( t.at.y, 2 )
                           + ") carries " + Num( t.amps ) + " A, more than the " + Num( t.limitA ) + " A IPC-2221 allows it for a "
                           + Num( rise ) + " K rise. Widen it to " + Num( wNeed, 2 ) + " mm or pour the connection.",
                   t.layer };
        f.hasAt = true;
        f.at = t.at;
        res.findings.push_back( f );
    }

    shown = 0;

    for( const IR_VIA& v : res.vias )
    {
        if( !v.over || shown >= 8 )
            continue;

        shown++;
        FINDING f{ "ir.via", "warning",
                   "The via at (" + Num( v.at.x, 2 ) + ", " + Num( v.at.y, 2 ) + ") carries " + Num( v.amps ) + " A, more than the "
                           + Num( v.limitA, 2 ) + " A one " + Num( v.drill ) + " mm via is good for (IPC-2221, " + Num( rise )
                           + " K). Add vias beside it.",
                   "" };
        f.hasAt = true;
        f.at = v.at;
        res.findings.push_back( f );
    }

    if( res.hasPeak )
    {
        // a pour's neck carries what a track of the same width may, per mm of width
        int    li = m.LayerIndex( res.peakLayer );
        double lim = Ipc2221Amps( 1 * ( thick[li] * 1e3 ), rise, inner( li ) );

        if( res.peakAperMm > lim )
        {
            FINDING f{ "ir.density", "warning",
                       "The copper on " + res.peakLayer + " near (" + Num( res.peakAt.x, 2 ) + ", " + Num( res.peakAt.y, 2 )
                               + ") carries " + Num( R2( res.peakAperMm ), 2 ) + " A per mm of width (" + Num( R2( res.peakAmm2 ), 2 )
                               + " A/mm2), more than the " + Num( R2( lim ), 2 ) + " A/mm IPC-2221 allows a track for a "
                               + Num( rise ) + " K rise: a neck in the pour. Widen it there.",
                       res.peakLayer };
            f.hasAt = true;
            f.at = res.peakAt;
            res.findings.push_back( f );
        }

        res.peakAmm2 = R2( res.peakAmm2 );
        res.peakAperMm = R3( res.peakAperMm );
    }

    if( srcWhy != "as given" )
        res.notes.push_back( "The source is " + srcWhy + "." );

    res.ok = std::none_of( res.findings.begin(), res.findings.end(), []( const FINDING& f ) { return f.level == "error"; } );
    res.net = Bare( net );
    res.volts = volts;
    res.current = R3( current );

    for( int p : src )
        res.source.push_back( padName( p ) );

    if( res.tracks.size() > 40 )
        res.tracks.resize( 40 );

    if( res.vias.size() > 40 )
        res.vias.resize( 40 );

    res.powerMw = R2( power * 1000 );
    res.cellMm = h;
    res.unknowns = U;
    res.iterations = sol.iterations;
    res.residual = sol.residual;
    res.resistivity = rho;

    res.heatPoints.erase( std::remove_if( res.heatPoints.begin(), res.heatPoints.end(),
                                          []( const IR_HEAT_POINT& q ) { return !( q.w > 0 ); } ),
                          res.heatPoints.end() );

    if( o.tempAt && std::isfinite( cuMax ) )
        res.copperMaxC = R2( cuMax );

    return res;
}


std::vector<std::string> SupplyNets( const PHYSICS& m )
{
    std::map<std::string, int> padCount;
    std::set<std::string>      withCopper;

    for( const PHYS_PAD& p : m.pads )
    {
        if( !p.net.empty() )
            padCount[p.net]++;
    }

    for( const PHYS_TRACK& t : m.tracks )
        withCopper.insert( t.net );

    for( const PHYS_FILL& f : m.fills )
        withCopper.insert( f.net );

    std::vector<std::string> out;

    for( const auto& [net, n] : padCount )
    {
        if( IsGround( net ) || !IsSupply( net ) || n < 2 || !withCopper.count( net ) )
            continue;

        out.push_back( net );
    }

    std::sort( out.begin(), out.end(), []( const std::string& p, const std::string& q )
               {
                   double vp = std::max( 0.0, VoltsOf( p ) ), vq = std::max( 0.0, VoltsOf( q ) );
                   return vp != vq ? vp > vq : p < q;
               } );
    return out;
}


std::vector<std::string> IrSummary( const IR_RESULT& r )
{
    std::vector<std::string> out;
    std::string              src;

    for( const std::string& s : r.source )
        src += ( src.empty() ? "" : ", " ) + s;

    out.push_back( r.net + " at " + Num( r.volts ) + " V from " + src + ", " + Num( r.current ) + " A to "
                   + std::to_string( r.loads.size() ) + " load pin" + ( r.loads.size() == 1 ? "" : "s" ) + "." );

    if( const IR_LOAD* w = r.Worst() )
        out.push_back( "Worst load: " + w->pad + " at " + Num( w->volts ) + " V, " + Num( w->dropMv, 2 ) + " mV ("
                       + Num( w->dropPct, 2 ) + " %) down." );

    if( r.hasPeak )
        out.push_back( "Densest current: " + Num( r.peakAmm2, 2 ) + " A/mm² (" + Num( r.peakAperMm ) + " A per mm of width) on "
                       + r.peakLayer + " near (" + Num( r.peakAt.x, 2 ) + ", " + Num( r.peakAt.y, 2 ) + ")." );

    out.push_back( Num( r.powerMw, 2 ) + " mW lost in the copper." );
    return out;
}


std::string IrBestLayer( const IR_RESULT& r )
{
    std::string best;
    double      most = -1;

    for( const LAYER_MAP& mp : r.drop )
    {
        double n = 0;

        for( float v : mp.v )
        {
            if( std::isfinite( v ) )
                n += mp.h * mp.h;
        }

        for( const IR_SEGMENT& sg : r.segments )
        {
            if( sg.layer == mp.layer )
                n += std::hypot( sg.x2 - sg.x1, sg.y2 - sg.y1 ) * sg.w;
        }

        if( n > most )
        {
            most = n;
            best = mp.layer;
        }
    }

    return best;
}


void IrRange( const IR_RESULT& r, bool aDensity, double& lo, double& hi )
{
    lo = INFINITY;
    hi = -INFINITY;
    std::vector<double> all;

    auto take = [&]( double v )
    {
        if( !std::isfinite( v ) )
            return;

        lo = std::min( lo, v );
        hi = std::max( hi, v );

        if( aDensity )
            all.push_back( v );
    };

    for( const LAYER_MAP& mp : aDensity ? r.density : r.drop )
    {
        for( float v : mp.v )
            take( v );
    }

    for( const IR_SEGMENT& sg : r.segments )
    {
        if( aDensity )
            take( sg.j );
        else
        {
            take( sg.mv1 );
            take( sg.mv2 );
        }
    }

    if( !std::isfinite( lo ) )
    {
        lo = hi = 0;
        return;
    }

    if( aDensity )
    {
        std::sort( all.begin(), all.end() );
        double p = all[(size_t) std::floor( all.size() * 0.995 )];
        lo = 0;
        hi = p > 0 ? p : hi;
        return;
    }

    lo = std::min( 0.0, lo );
}

} // namespace ANALYSIS
