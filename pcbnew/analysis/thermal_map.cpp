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

#include "thermal_map.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <regex>

namespace ANALYSIS
{

static const double K_CU = 385, K_DP = 0.8, K_DZ = 0.3, EMIS = 0.9, SIGMA_SB = 5.670e-8;

static const char* LINEAR_RE =
        R"(ldo|linear|ams1117|ap2112|ap7\d|tlv7\d|tlv1117|lm1117|lp2985|lp5907|lp38|xc62|me62|ht7|rt9\d|mcp17|ncp1117|ld1117|ld39|spx3819|mic5|tps7\d|tlv755|78\d\d|l78|79\d\d)";
static const char* IN_PIN_RE = R"(^(VIN|IN|INPUT|VI|VCC_?IN|V_?IN\d*)$)";
static const char* POWER_F = R"(^(power|pd|p_?d|power[ _-]?dissipation|dissipation|heat|watts?)$)";
static const char* TMAX_F =
        R"(^(t_?max|tj_?max|max(imum)?[ _-]?temp(erature)?|temp(erature)?[ _-]?max|operating[ _-]?temp(erature)?([ _-]?range)?|temperature)$)";
static const char* THETA_F = R"(^(theta[ _-]?jb|rth[ _-]?jb|θjb|theta[ _-]?jc|rth[ _-]?jc|θjc)$)";


double ParseWatts( const std::string& s )
{
    std::string t;

    for( char c : s )
    {
        if( !std::isspace( (unsigned char) c ) )
            t += c;
    }

    std::smatch m;

    if( std::regex_match( t, m, std::regex( R"(^(\d+)/(\d+)W?$)", std::regex::icase ) ) )
        return std::stod( m[1].str() ) / std::stod( m[2].str() );

    if( !std::regex_match( t, m, std::regex( R"(^(\d+(?:\.\d+)?)(m|µ|u)?W?$)", std::regex::icase ) ) )
        return -1;

    double v = std::stod( m[1].str() );

    if( m[2].matched )
        v *= ( m[2].str() == "m" || m[2].str() == "M" ) ? 1e-3 : 1e-6;

    return v;
}


double ParseMaxTemp( const std::string& s )
{
    std::string t = s;

    for( char& c : t )
    {
        if( c == '~' )
            c = ' ';
    }

    std::regex  re( R"([+-]?\d+(?:\.\d+)?)" );
    double      best = NAN;

    for( auto it = std::sregex_iterator( t.begin(), t.end(), re ); it != std::sregex_iterator(); ++it )
    {
        double v = std::stod( it->str() );

        if( std::isfinite( v ) && !( v <= best ) )
            best = v;
    }

    return best;
}


static bool reMatch( const std::string& s, const char* re )
{
    return std::regex_search( s, std::regex( re, std::regex::icase ) );
}


THERMAL_RESULT ThermalMap( const PHYSICS& m, const THERMAL_OPTIONS& o )
{
    THERMAL_RESULT res;
    const double   ambient = o.ambientC;
    const double   airflow = o.airflowMs > 0 ? o.airflowMs : 0;
    const double   tp = o.plating > 0 ? o.plating : 0.025;
    const double   boardMax = o.boardMaxC > 0 ? o.boardMaxC : 105;
    const int      L = (int) m.copper.size();

    if( !L )
        throw ANALYSIS_ERROR( "The board has no copper layer." );

    if( m.stack.assumed )
        res.assumed.push_back( "the stackup (none is set: " + m.stack.text + ")" );

    if( m.unfilledZones )
        res.findings.push_back( { "zones.unfilled", "warning",
                                  std::to_string( m.unfilledZones ) + ( m.unfilledZones > 1 ? " zones are" : " zone is" )
                                          + " not filled, so their copper does not spread the heat. Fill the zones and "
                                            "run it again.",
                                  "" } );

    // ---- the outline and the grid
    RINGS  outline = m.outline;
    double bx0 = INFINITY, by0 = INFINITY, bx1 = -INFINITY, by1 = -INFINITY;

    for( const RING& r : outline )
    {
        for( const PT& p : r )
        {
            bx0 = std::min( bx0, p.x );
            by0 = std::min( by0, p.y );
            bx1 = std::max( bx1, p.x );
            by1 = std::max( by1, p.y );
        }
    }

    if( !std::isfinite( bx0 ) || bx1 - bx0 < 0.5 || by1 - by0 < 0.5 )
    {
        bx0 = by0 = INFINITY;
        bx1 = by1 = -INFINITY;

        for( const PHYS_PAD& p : m.pads )
        {
            bx0 = std::min( bx0, p.x - 3 );
            by0 = std::min( by0, p.y - 3 );
            bx1 = std::max( bx1, p.x + 3 );
            by1 = std::max( by1, p.y + 3 );
        }

        if( !std::isfinite( bx0 ) )
            throw ANALYSIS_ERROR( "The board has no outline and no parts." );

        res.assumed.push_back( "the board's extent (there is no Edge.Cuts outline: the parts' area and 3 mm round it)" );
        outline.clear();
    }

    const double W = bx1 - bx0, Hh = by1 - by0;
    double       h = o.cell > 0 ? o.cell : std::max( 0.2, std::min( 2.0, std::sqrt( W * Hh / 40000 ) ) );
    h = std::max( 0.05, std::round( h * 20 ) / 20 );
    const int nx = std::max( 1, (int) std::ceil( W / h ) ), ny = std::max( 1, (int) std::ceil( Hh / h ) );
    const int ncell = nx * ny;

    if( (double) ncell * L > 3e6 )
        throw ANALYSIS_ERROR( Num( R2( W ) ) + " x " + Num( R2( Hh ) ) + " mm on " + std::to_string( L )
                              + " layers is too many cells at " + Num( h ) + " mm. Give a larger cell." );

    GRID g;
    g.x0 = bx0;
    g.y0 = by0;
    g.h = h;
    g.nx = nx;
    g.ny = ny;

    auto cellAt = [&]( double x, double y ) -> int
    {
        int i = (int) std::floor( ( x - g.x0 ) / h ), j = (int) std::floor( ( y - g.y0 ) / h );
        return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : j * nx + i;
    };

    // inside the outline: even-odd on its edges along each row of cell centres
    std::vector<uint8_t> mask( ncell, 0 );

    if( outline.empty() )
    {
        std::fill( mask.begin(), mask.end(), 1 );
    }
    else
    {
        std::vector<double> xs;

        for( int j = 0; j < ny; j++ )
        {
            double y = g.y0 + ( j + 0.5 ) * h;
            xs.clear();

            for( const RING& r : outline )
            {
                for( size_t k = 0; k < r.size(); k++ )
                {
                    const PT& a = r[k];
                    const PT& b = r[( k + 1 ) % r.size()];

                    if( ( a.y > y ) != ( b.y > y ) )
                        xs.push_back( a.x + ( y - a.y ) * ( b.x - a.x ) / ( b.y - a.y ) );
                }
            }

            std::sort( xs.begin(), xs.end() );

            for( size_t k = 0; k + 1 < xs.size(); k += 2 )
            {
                int i0 = std::max( 0, (int) std::ceil( ( xs[k] - g.x0 ) / h - 0.5 ) );
                int i1 = std::min( nx - 1, (int) std::floor( ( xs[k + 1] - g.x0 ) / h - 0.5 ) );

                for( int i = i0; i <= i1; i++ )
                    mask[j * nx + i] = 1;
            }
        }

        if( std::none_of( mask.begin(), mask.end(), []( uint8_t v ) { return v; } ) )
        {
            std::fill( mask.begin(), mask.end(), 1 );
            res.notes.push_back( "The Edge.Cuts outline is not closed: the whole of its extent is taken as the board." );
        }
    }

    double area = 0, perim = 0;

    for( int j = 0; j < ny; j++ )
    {
        for( int i = 0; i < nx; i++ )
        {
            int c = j * nx + i;

            if( !mask[c] )
                continue;

            area += h * h;

            if( i == 0 || !mask[c - 1] )
                perim += h;

            if( i == nx - 1 || !mask[c + 1] )
                perim += h;

            if( j == 0 || !mask[c - nx] )
                perim += h;

            if( j == ny - 1 || !mask[c + nx] )
                perim += h;
        }
    }

    // ---- the stackup: copper thickness and the dielectric between neighbours (m)
    std::vector<double> cuT, cuZ;
    bool                stackOk = true;

    for( const CU_LAYER& l : m.copper )
    {
        const CU_LAYER* c = m.stack.Cu( l.name );

        if( !c )
        {
            stackOk = false;
            break;
        }

        cuT.push_back( c->t * 1e-3 );
        cuZ.push_back( c->z * 1e-3 );
    }

    if( !stackOk )
    {
        cuT.clear();
        cuZ.clear();

        for( int i = 0; i < L; i++ )
        {
            cuT.push_back( 35e-6 );
            cuZ.push_back( L > 1 ? i * 1.6e-3 / ( L - 1 ) : 0 );
        }

        res.assumed.push_back( "1.6 mm of FR-4 between the outer layers, evenly shared" );
    }

    std::vector<double> dz;

    for( int i = 0; i + 1 < L; i++ )
        dz.push_back( std::max( 20e-6, cuZ[i + 1] - ( cuZ[i] + cuT[i] ) ) );

    const double total = L > 1 ? cuZ[L - 1] + cuT[L - 1] - cuZ[0] : 1.6e-3;
    std::vector<double> dielHalf( L );

    for( int i = 0; i < L; i++ )
        dielHalf[i] = L == 1 ? total : ( i > 0 ? dz[i - 1] / 2 : 0 ) + ( i + 1 < L ? dz[i] / 2 : 0 );

    // ---- copper cover of each layer, every net
    const int    NX = nx * S, NY = ny * S;
    const double hm = h * 1e-3;
    std::vector<std::vector<float>> cover( L );

    for( int li = 0; li < L; li++ )
    {
        std::vector<uint8_t> bits( (size_t) NX * NY, 0 );

        for( const PHYS_FILL& f : m.fills )
        {
            if( f.li == li )
                RasterRings( f.rings, g, bits );
        }

        for( size_t pi = 0; pi < m.pads.size(); pi++ )
        {
            const RINGS& polys = m.PadRings( (int) pi, li );

            if( !polys.empty() )
                RasterRings( polys, g, bits );
        }

        std::vector<float> cov( ncell, 0.f );

        for( int j = 0; j < NY; j++ )
        {
            int    cj = ( j / S ) * nx;
            size_t row = (size_t) j * NX;

            for( int i = 0; i < NX; i++ )
            {
                if( bits[row + i] )
                    cov[cj + i / S] += 1.f / ( S * S );
            }
        }

        // tracks and via rings by their area (a track narrower than a sample would be missed by the raster)
        for( const PHYS_TRACK& t : m.tracks )
        {
            if( t.li != li )
                continue;

            double len = t.Length();
            int    n = std::max( 1, (int) std::ceil( len / ( h / 4 ) ) );

            for( int s = 0; s < n; s++ )
            {
                PT  p = t.At( ( s + 0.5 ) / n );
                int c = cellAt( p.x, p.y );

                if( c >= 0 )
                    cov[c] += (float) ( ( len / n ) * t.w / ( h * h ) );
            }
        }

        for( const PHYS_VIA& v : m.vias )
        {
            if( std::find( v.layers.begin(), v.layers.end(), li ) == v.layers.end() )
                continue;

            int c = cellAt( v.x, v.y );

            if( c >= 0 )
                cov[c] += (float) ( M_PI * v.size * v.size / 4 / ( h * h ) );
        }

        for( float& c : cov )
            c = std::min( c, 1.f );

        cover[li] = std::move( cov );
    }

    // vertical conductance added by barrels, per gap between layers and cell (W/K)
    std::vector<std::vector<double>> barrelG( dz.size(), std::vector<double>( ncell, 0 ) );

    auto addHole = [&]( double x, double y, double drill, int s0, int s1 )
    {
        int c = cellAt( x, y );

        if( c < 0 || s1 <= s0 )
            return;

        double a = M_PI * ( drill + tp ) * tp * 1e-6;

        for( int i = s0; i < s1; i++ )
            barrelG[i][c] += K_CU * a / ( dz[i] + ( cuT[i] + cuT[i + 1] ) / 2 );
    };

    for( const PHYS_VIA& v : m.vias )
    {
        if( v.layers.size() >= 2 )
            addHole( v.x, v.y, v.drill, v.layers.front(), v.layers.back() );
    }

    for( const PHYS_PAD& p : m.pads )
    {
        if( p.thruHole && p.drill > 0 )
            addHole( p.x, p.y, p.drill, 0, L - 1 );
    }

    // ---- the unknowns: layer-major, cell order, so every row's columns come sorted
    std::vector<int> id( (size_t) L * ncell, -1 );
    int              U = 0;

    for( int li = 0; li < L; li++ )
    {
        for( int c = 0; c < ncell; c++ )
        {
            if( mask[c] )
                id[(size_t) li * ncell + c] = U++;
        }
    }

    std::vector<std::vector<double>> ks( L, std::vector<double>( ncell ) );

    for( int li = 0; li < L; li++ )
    {
        for( int c = 0; c < ncell; c++ )
            ks[li][c] = K_CU * cuT[li] * cover[li][c] + K_DP * dielHalf[li];
    }

    const double hm2 = hm * hm;
    std::vector<std::vector<double>> gz( dz.size(), std::vector<double>( ncell ) );

    for( size_t i = 0; i < dz.size(); i++ )
    {
        for( int c = 0; c < ncell; c++ )
            gz[i][c] = K_DZ * hm2 / dz[i] + barrelG[i][c];
    }

    auto harm = []( double a, double b ) { return a > 0 && b > 0 ? 2 * a * b / ( a + b ) : 0; };

    // the structure once; the surface terms (the diagonal) change with the air's coefficients
    std::vector<int>    rs( U + 1, 0 ), ci, selfAt( U );
    std::vector<double> cv, baseDiag( U );

    for( int li = 0; li < L; li++ )
    {
        for( int j = 0; j < ny; j++ )
        {
            for( int i = 0; i < nx; i++ )
            {
                int c = j * nx + i;
                int r = id[(size_t) li * ncell + c];

                if( r < 0 )
                    continue;

                std::vector<std::pair<int, double>> nb;

                if( li > 0 )
                    nb.emplace_back( id[(size_t) ( li - 1 ) * ncell + c], gz[li - 1][c] );

                if( j > 0 && mask[c - nx] )
                    nb.emplace_back( id[(size_t) li * ncell + c - nx], harm( ks[li][c], ks[li][c - nx] ) );

                if( i > 0 && mask[c - 1] )
                    nb.emplace_back( id[(size_t) li * ncell + c - 1], harm( ks[li][c], ks[li][c - 1] ) );

                size_t lo = nb.size();

                if( i + 1 < nx && mask[c + 1] )
                    nb.emplace_back( id[(size_t) li * ncell + c + 1], harm( ks[li][c], ks[li][c + 1] ) );

                if( j + 1 < ny && mask[c + nx] )
                    nb.emplace_back( id[(size_t) li * ncell + c + nx], harm( ks[li][c], ks[li][c + nx] ) );

                if( li + 1 < L )
                    nb.emplace_back( id[(size_t) ( li + 1 ) * ncell + c], gz[li][c] );

                double d = 0;

                for( const auto& e : nb )
                    d += e.second;

                for( size_t k = 0; k < lo; k++ )
                {
                    ci.push_back( nb[k].first );
                    cv.push_back( -nb[k].second );
                }

                selfAt[r] = (int) ci.size();
                ci.push_back( r );
                cv.push_back( d );
                baseDiag[r] = d;

                for( size_t k = lo; k < nb.size(); k++ )
                {
                    ci.push_back( nb[k].first );
                    cv.push_back( -nb[k].second );
                }

                rs[r + 1] = (int) ci.size();
            }
        }
    }

    std::vector<double> diag( U );

    // ---- the parts' power
    auto fpByRef = [&]( const std::string& ref ) -> int
    {
        for( size_t i = 0; i < m.footprints.size(); i++ )
        {
            if( m.footprints[i].ref == ref )
                return (int) i;
        }

        return -1;
    };

    std::map<std::string, std::pair<double, std::string>> power;   // ref -> watts, from
    std::vector<std::string>                              powerOrder;

    auto setPower = [&]( const std::string& ref, double w, const std::string& from )
    {
        if( !power.count( ref ) )
            powerOrder.push_back( ref );

        power[ref] = { w, from };
    };

    std::map<std::string, double> given;

    for( const auto& [k, v] : o.powers )
    {
        if( !( v >= 0 ) )
            throw ANALYSIS_ERROR( "The power of " + k + " must be in watts." );

        if( fpByRef( k ) < 0 )
            throw ANALYSIS_ERROR( "There is no part " + k + " on the board." );

        given[k] = v;
    }

    for( const PHYS_FP& f : m.footprints )
    {
        if( given.count( f.ref ) )
        {
            setPower( f.ref, given[f.ref], "given" );
            continue;
        }

        std::string fv = f.Field( POWER_F );
        double      w = fv.empty() ? -1 : ParseWatts( fv );

        if( w > 0 )
            setPower( f.ref, w, "field" );
    }

    // ---- the rails
    std::vector<IR_OPTIONS> railSpecs;

    for( const THERMAL_RAIL& r : o.rails )
    {
        IR_OPTIONS opt;
        opt.net = r.net;
        opt.tempC = ambient;
        opt.plating = tp;
        // the rail's copper on cells no finer than half the thermal grid's (narrow tracks stay resistors of their own)
        opt.cell = r.cell > 0 ? r.cell : std::max( 0.1, h / 2 );

        if( r.current > 0 )
            opt.current = r.current;

        opt.loads = r.loads;
        opt.source = r.source;

        if( r.volts > 0 )
            opt.volts = r.volts;

        if( opt.current <= 0 && opt.loads.empty() )
            throw ANALYSIS_ERROR( "Say what " + r.net + " carries: " + r.net + "=0.5 (A) or its loads." );

        railSpecs.push_back( opt );
    }

    if( power.empty() && railSpecs.empty() )
        throw ANALYSIS_ERROR( "Nothing heats the board: give each part's power (U1=0.5, or a Power field on the part) or "
                              "the current of a supply net (3V3=0.5)." );

    // where each part's heat goes in: the cells under its pads, weighted by the pads' area
    std::map<std::string, std::vector<std::pair<int, double>>> cellsOf;

    auto padCells = [&]( const PHYS_FP& f ) -> std::vector<std::pair<int, double>>
    {
        std::map<int, double> acc;
        int sideLi = std::max( 0, m.LayerIndex( f.back ? "B.Cu" : "F.Cu" ) );

        for( int pi : f.pads )
        {
            const PHYS_PAD& p = m.pads[pi];
            int             li0 = -1;

            if( p.thruHole )
                li0 = sideLi;
            else
            {
                for( int l = 0; l < L; l++ )
                {
                    if( p.on[l] )
                    {
                        li0 = l;
                        break;
                    }
                }
            }

            if( li0 < 0 )
                continue;

            const RINGS&     polys = m.PadRings( pi, li0 );
            double           pa = std::max( 1e-4, p.w * p.h );
            std::vector<int> pts;

            if( !polys.empty() )
            {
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

                double st = std::max( 0.02, std::min( { h / 3, ( x1 - x0 ) / 3, ( y1 - y0 ) / 3 } ) );

                for( double y = y0 + st / 2; y < y1; y += st )
                {
                    for( double x = x0 + st / 2; x < x1; x += st )
                    {
                        if( InRings( polys, x, y ) )
                        {
                            int c = cellAt( x, y );

                            if( c >= 0 )
                                pts.push_back( c );
                        }
                    }
                }
            }

            if( pts.empty() )
            {
                int c = cellAt( p.x, p.y );

                if( c >= 0 )
                    pts.push_back( c );
            }

            for( int c : pts )
            {
                int k = id[(size_t) li0 * ncell + c];

                if( k >= 0 )
                    acc[k] += pa / pts.size();
            }
        }

        if( acc.empty() )
        {
            int c = cellAt( f.x, f.y );
            int k = c >= 0 ? id[(size_t) sideLi * ncell + c] : -1;

            if( k >= 0 )
                acc[k] = 1;
        }

        double tot = 0;

        for( const auto& e : acc )
            tot += e.second;

        std::vector<std::pair<int, double>> v;

        for( const auto& e : acc )
            v.emplace_back( e.first, e.second / tot );

        return v;
    };

    auto partCells = [&]( const PHYS_FP& f ) -> const std::vector<std::pair<int, double>>&
    {
        auto it = cellsOf.find( f.ref );

        if( it == cellsOf.end() )
            it = cellsOf.emplace( f.ref, padCells( f ) ).first;

        return it->second;
    };

    // ---- the coupled solve
    std::vector<double> theta( U, 0 ), q( U, 0 ), surfTop( U, 0 ), surfBot( U, 0 );

    for( int c = 0; c < ncell; c++ )
    {
        if( !mask[c] )
            continue;

        surfTop[id[c]] = hm2;
        surfBot[id[(size_t) ( L - 1 ) * ncell + c]] += hm2;
    }

    const double Lc = std::max( 1e-3, ( area / std::max( perim, 1e-6 ) ) * 1e-3 );
    const double Lflow = std::max( 1e-3, W * 1e-3 );
    const bool   fixedTop = o.hTop > 0, fixedBot = o.hBottom > 0;

    auto airH = [&]( double rise, bool top ) -> double
    {
        double dT = std::max( 1.0, rise );
        double Tk = ambient + 273.15, Ts = Tk + rise;
        double nat = ( top ? 1.32 : 0.66 ) * std::pow( dT / Lc, 0.25 );
        double conv = airflow > 0 ? std::max( 3.9 * std::sqrt( airflow / Lflow ), nat ) : nat;
        return conv + EMIS * SIGMA_SB * ( Ts * Ts + Tk * Tk ) * ( Ts + Tk );
    };

    double hTop = fixedTop ? o.hTop : airH( 10, true ), hBot = fixedBot ? o.hBottom : airH( 10, false );
    double hUsed[2] = { hTop, hBot };

    auto tempFn = [&]( int li, double x, double y ) -> double
    {
        int c = cellAt( x, y );
        int k = li >= 0 && li < L && c >= 0 ? id[(size_t) li * ncell + c] : -1;
        return k >= 0 ? ambient + theta[k] : ambient;
    };

    const bool couple = o.couple;
    std::vector<std::unique_ptr<IR_RESULT>> irs, irsCold;
    std::vector<std::string>                railErr;
    int    it = 0, solverIt = 0;
    bool   settled = false;
    double copperW = 0, partsW = 0;
    const int maxIt = 12;

    for( ; it < maxIt; it++ )
    {
        // the rails' copper, at the temperature it is now
        irs.clear();

        for( const IR_OPTIONS& spec : railSpecs )
        {
            IR_OPTIONS opt = spec;

            if( it > 0 && couple )
                opt.tempAt = tempFn;

            try
            {
                irs.push_back( std::make_unique<IR_RESULT>( IrDrop( m, opt ) ) );
            }
            catch( const ANALYSIS_ERROR& e )
            {
                if( it == 0 )
                    railErr.push_back( Bare( spec.net ) + ": " + e.what() );

                irs.push_back( nullptr );
            }
        }

        if( it == 0 )
        {
            for( const auto& r : irs )
                irsCold.push_back( r ? std::make_unique<IR_RESULT>( *r ) : nullptr );
        }

        std::fill( q.begin(), q.end(), 0 );
        copperW = 0;
        partsW = 0;

        // a linear regulator's (Vin - Vout) I, for a regulator whose power is not otherwise known
        if( it == 0 )
        {
            for( size_t i = 0; i < railSpecs.size(); i++ )
            {
                const IR_RESULT* r = irs[i].get();

                if( !r || r->source.empty() )
                    continue;

                std::string ref = r->source[0].substr( 0, r->source[0].find( '.' ) );
                int         fi = fpByRef( ref );

                if( fi < 0 || power.count( ref ) || !reMatch( m.footprints[fi].lib + " " + m.footprints[fi].value, LINEAR_RE ) )
                    continue;

                double vin = -1;

                for( int pi : m.footprints[fi].pads )
                {
                    const PHYS_PAD& p = m.pads[pi];

                    if( std::regex_match( p.pinFunction, std::regex( IN_PIN_RE, std::regex::icase ) ) && !p.net.empty()
                        && !IsGround( p.net ) )
                    {
                        vin = VoltsOf( p.net );
                        break;
                    }
                }

                if( vin > r->volts )
                {
                    setPower( ref, ( vin - r->volts ) * r->current, "regulator" );
                    res.assumed.push_back( ref + "'s power: a linear regulator, (" + Num( vin ) + " - " + Num( r->volts ) + " V) x "
                                           + Num( r->current ) + " A = " + Num( R2( ( vin - r->volts ) * r->current * 1000 ), 2 )
                                           + " mW" );
                }
                else
                {
                    res.notes.push_back( ref + " looks like a linear regulator, but the voltage of its input pin's net does "
                                               "not show in its name: give its power." );
                }
            }
        }

        for( const std::string& ref : powerOrder )
        {
            const auto& p = power[ref];
            int         fi = fpByRef( ref );

            if( fi < 0 || !( p.first > 0 ) )
                continue;

            for( const auto& [k, w] : partCells( m.footprints[fi] ) )
                q[k] += p.first * w;

            partsW += p.first;
        }

        for( const auto& r : irs )
        {
            if( !r )
                continue;

            for( const LAYER_MAP& mp : r->heat )
            {
                int li = m.LayerIndex( mp.layer );

                if( li < 0 )
                    continue;

                for( size_t c2 = 0; c2 < mp.v.size(); c2++ )
                {
                    double w = mp.v[c2];

                    if( !( w > 0 ) )
                        continue;

                    int c = cellAt( mp.x0 + ( c2 % mp.nx + 0.5 ) * mp.h, mp.y0 + ( c2 / mp.nx + 0.5 ) * mp.h );
                    int k = c >= 0 ? id[(size_t) li * ncell + c] : -1;

                    if( k >= 0 )
                    {
                        q[k] += w;
                        copperW += w;
                    }
                }
            }

            for( const IR_HEAT_POINT& hp : r->heatPoints )
            {
                int c = cellAt( hp.x, hp.y );
                int k = c >= 0 ? id[(size_t) hp.li * ncell + c] : -1;

                if( k >= 0 )
                {
                    q[k] += hp.w;
                    copperW += hp.w;
                }
            }

            for( const IR_SEGMENT& sg : r->segments )
            {
                if( !( sg.p > 0 ) )
                    continue;

                double len = std::hypot( sg.x2 - sg.x1, sg.y2 - sg.y1 );
                int    n = std::max( 1, (int) std::ceil( len / ( h / 2 ) ) );

                for( int s = 0; s < n; s++ )
                {
                    double u = ( s + 0.5 ) / n;
                    int    c = cellAt( sg.x1 + ( sg.x2 - sg.x1 ) * u, sg.y1 + ( sg.y2 - sg.y1 ) * u );
                    int    k = c >= 0 ? id[(size_t) sg.li * ncell + c] : -1;

                    if( k >= 0 )
                    {
                        q[k] += sg.p / n;
                        copperW += sg.p / n;
                    }
                }
            }
        }

        if( !( partsW + copperW > 0 ) )
            break;

        for( int r = 0; r < U; r++ )
        {
            diag[r] = baseDiag[r] + hTop * surfTop[r] + hBot * surfBot[r];
            cv[selfAt[r]] = diag[r];
        }

        std::vector<double> prev = theta;
        PCG_RESULT          sol = Pcg( rs, ci, cv, diag, q, theta );
        solverIt += sol.iterations;
        hUsed[0] = hTop;
        hUsed[1] = hBot;

        double change = 0;

        for( int r = 0; r < U; r++ )
            change = std::max( change, std::abs( theta[r] - prev[r] ) );

        // the air's coefficients at the surfaces' mean rise
        double topRise = 0, botRise = 0;
        int    nTop = 0;

        for( int c = 0; c < ncell; c++ )
        {
            if( mask[c] )
            {
                topRise += theta[id[c]];
                botRise += theta[id[(size_t) ( L - 1 ) * ncell + c]];
                nTop++;
            }
        }

        double hT2 = fixedTop ? o.hTop : airH( topRise / std::max( 1, nTop ), true );
        double hB2 = fixedBot ? o.hBottom : airH( botRise / std::max( 1, nTop ), false );
        bool   hMoved = std::abs( hT2 - hTop ) > 0.02 * hTop || std::abs( hB2 - hBot ) > 0.02 * hBot;
        hTop = hT2;
        hBot = hB2;
        bool railsMove = couple && !railSpecs.empty();

        if( ( it > 0 && change < 0.1 && !hMoved ) || ( !railsMove && !hMoved && it > 0 )
            || ( !railsMove && fixedTop && fixedBot ) )
        {
            settled = true;
            it++;
            break;
        }
    }

    for( const std::string& t : railErr )
        res.findings.push_back( { "thermal.rail", "warning", "Could not solve the rail " + t, "" } );

    if( !( partsW + copperW > 0 ) )
    {
        std::string why;

        for( const std::string& t : railErr )
            why += ( why.empty() ? "" : " " ) + t;

        throw ANALYSIS_ERROR( railErr.empty() ? "Nothing heats the board: the parts given have no power and the rails "
                                                "carry no current."
                                              : "Nothing heats the board: " + why );
    }

    if( !settled )
        res.notes.push_back( "The coupling had not settled after " + std::to_string( maxIt )
                             + " rounds; the temperatures are the last round's." );

    // ---- answers
    double hotC = -INFINITY;

    for( int li = 0; li < L; li++ )
    {
        LAYER_MAP mp;
        mp.layer = m.copper[li].name;
        mp.x0 = g.x0;
        mp.y0 = g.y0;
        mp.h = h;
        mp.nx = nx;
        mp.ny = ny;
        mp.v.assign( ncell, NAN );

        for( int c = 0; c < ncell; c++ )
        {
            int k = id[(size_t) li * ncell + c];

            if( k < 0 )
                continue;

            mp.v[c] = (float) ( ambient + theta[k] );

            if( mp.v[c] > hotC )
            {
                hotC = mp.v[c];
                res.maxAt = { R2( g.x0 + ( c % nx + 0.5 ) * h ), R2( g.y0 + ( c / nx + 0.5 ) * h ) };
                res.maxLayer = mp.layer;
            }
        }

        res.maps.push_back( std::move( mp ) );
    }

    // the heat to the air at the coefficients the last solve used (it balances what went in)
    hTop = hUsed[0];
    hBot = hUsed[1];
    double toTop = 0, toBot = 0;

    for( int r = 0; r < U; r++ )
    {
        toTop += hTop * surfTop[r] * theta[r];
        toBot += hBot * surfBot[r] * theta[r];
    }

    auto lookup = []( const std::vector<std::pair<std::string, double>>& v, const std::string& k ) -> double
    {
        for( const auto& e : v )
        {
            if( e.first == k )
                return e.second;
        }

        return NAN;
    };

    // the parts: their board temperature, their junction's with theta_jb, against their limit
    std::vector<THERMAL_PART> parts;

    for( const PHYS_FP& f : m.footprints )
    {
        if( f.pads.empty() )
            continue;

        const auto& cells = partCells( f );

        if( cells.empty() )
            continue;

        double board = ambient;

        for( const auto& [k, w] : cells )
            board += theta[k] * w;

        auto   pit = power.find( f.ref );
        double watts = pit != power.end() ? pit->second.first : 0;
        double th = lookup( o.thetaJb, f.ref );

        if( !std::isfinite( th ) )
        {
            std::string tf = f.Field( THETA_F );
            th = tf.empty() ? NAN : std::atof( tf.c_str() );
        }

        double junction = std::isfinite( th ) && th > 0 && watts > 0 ? board + watts * th : NAN;
        double limGiven = lookup( o.limits, f.ref );
        std::string lf = f.Field( TMAX_F );
        double limField = lf.empty() ? NAN : ParseMaxTemp( lf );
        double maxC = std::isfinite( limGiven )   ? limGiven
                      : std::isfinite( limField ) ? limField
                      : std::isfinite( junction ) ? 125
                      : reMatch( f.ref, R"(^(R|C|L|FB|D|LED|TP|JP|SJ|NT|F)\d)" ) ? 125
                                                                                  : 85;
        double temp = std::isfinite( junction ) ? junction : board;

        THERMAL_PART p;
        p.ref = f.ref;
        p.value = f.value;
        p.watts = R3( watts );
        p.powerFrom = pit != power.end() ? pit->second.second : "none";
        p.boardC = R2( board );

        if( std::isfinite( junction ) )
        {
            p.junctionC = R2( junction );
            p.thetaJb = th;
        }

        p.tempC = R2( temp );
        p.maxC = maxC;
        p.marginC = R2( maxC - temp );
        p.over = temp > maxC;
        p.at = { R2( f.x ), R2( f.y ) };
        parts.push_back( p );
    }

    const double rise = hotC - ambient;
    std::vector<THERMAL_PART> shown;

    for( const THERMAL_PART& p : parts )
    {
        if( p.watts > 0 || p.over || p.marginC < 10 || p.tempC - ambient > 0.5 * rise )
            shown.push_back( p );
    }

    std::stable_sort( shown.begin(), shown.end(), []( const THERMAL_PART& a, const THERMAL_PART& b ) { return a.marginC < b.marginC; } );

    bool limitsDefaulted = false;

    for( const THERMAL_PART& p : shown )
    {
        int fi = fpByRef( p.ref );

        if( !std::isfinite( lookup( o.limits, p.ref ) ) && ( fi < 0 || m.footprints[fi].Field( TMAX_F ).empty() ) )
            limitsDefaulted = true;
    }

    if( limitsDefaulted )
        res.assumed.push_back( "the parts' limits where no Max Temp field or limit is given: 85 C for a chip's case (the "
                               "board under it), 125 C for a passive and for a junction (theta_jb given)" );

    // hotspots: the local peaks of the hottest layer at each cell, at least 3 mm apart
    std::vector<float> top( ncell, NAN );
    std::vector<int>   topLayer( ncell, 0 );

    for( int li = 0; li < L; li++ )
    {
        for( int c = 0; c < ncell; c++ )
        {
            float v = res.maps[li].v[c];

            if( std::isfinite( v ) && !( v <= top[c] ) )
            {
                top[c] = v;
                topLayer[c] = li;
            }
        }
    }

    std::vector<std::pair<int, float>> cand;
    const int                          R = 2;

    for( int j = 0; j < ny; j++ )
    {
        for( int i = 0; i < nx; i++ )
        {
            int   c = j * nx + i;
            float v = top[c];

            if( !std::isfinite( v ) || v - ambient < 0.3 * rise || rise < 0.5 )
                continue;

            bool peak = true;

            for( int dj = -R; dj <= R && peak; dj++ )
            {
                for( int di = -R; di <= R; di++ )
                {
                    int ii = i + di, jj = j + dj;

                    if( ( di || dj ) && ii >= 0 && jj >= 0 && ii < nx && jj < ny && top[jj * nx + ii] > v )
                    {
                        peak = false;
                        break;
                    }
                }
            }

            if( peak )
                cand.emplace_back( c, v );
        }
    }

    std::stable_sort( cand.begin(), cand.end(), []( const auto& a, const auto& b ) { return b.second < a.second; } );

    for( const auto& [c, v] : cand )
    {
        double x = g.x0 + ( c % nx + 0.5 ) * h, y = g.y0 + ( c / nx + 0.5 ) * h;
        bool   close = false;

        for( const THERMAL_HOTSPOT& s : res.hotspots )
            close = close || std::hypot( s.at.x - x, s.at.y - y ) < 3;

        if( close )
            continue;

        std::string nearRef;
        double      nd = 5;

        for( const PHYS_FP& f : m.footprints )
        {
            double d = std::hypot( f.x - x, f.y - y );

            for( int pi : f.pads )
                d = std::min( d, std::hypot( m.pads[pi].x - x, m.pads[pi].y - y ) );

            if( d < nd )
            {
                nd = d;
                nearRef = f.ref;
            }
        }

        double cw = 0;

        for( const auto& r : irs )
        {
            if( !r )
                continue;

            for( const LAYER_MAP& mp : r->heat )
            {
                int i2 = (int) std::floor( ( x - mp.x0 ) / mp.h ), j2 = (int) std::floor( ( y - mp.y0 ) / mp.h );
                int rr = (int) std::ceil( 1.5 / mp.h );

                for( int dj = -rr; dj <= rr; dj++ )
                {
                    for( int di = -rr; di <= rr; di++ )
                    {
                        int ii = i2 + di, jj = j2 + dj;

                        if( ii >= 0 && jj >= 0 && ii < mp.nx && jj < mp.ny )
                            cw += mp.v[jj * mp.nx + ii];
                    }
                }
            }
        }

        THERMAL_HOTSPOT s;
        s.c = R2( v );
        s.at = { R2( x ), R2( y ) };
        s.layer = m.copper[topLayer[c]].name;
        s.nearRef = nearRef;

        if( cw > 1e-4 )
            s.copperW = R3( cw );

        res.hotspots.push_back( s );

        if( res.hotspots.size() >= 8 )
            break;
    }

    // the rails, hot against cold
    for( size_t i = 0; i < railSpecs.size(); i++ )
    {
        const IR_RESULT* r = irs[i].get();
        const IR_RESULT* c = irsCold[i].get();

        if( !r || !c )
            continue;

        THERMAL_RAIL_OUT ro;
        ro.net = r->net;
        ro.currentA = r->current;
        ro.source = r->source;
        ro.dropMvCold = c->Worst() ? c->Worst()->dropMv : 0;
        ro.dropMv = r->Worst() ? r->Worst()->dropMv : 0;
        ro.dropPct = r->Worst() ? r->Worst()->dropPct : 0;
        ro.powerMwCold = c->powerMw;
        ro.powerMw = r->powerMw;
        ro.copperMaxC = std::isfinite( r->copperMaxC ) ? r->copperMaxC : ambient;
        ro.ok = r->ok;
        res.rails.push_back( ro );

        double cold = ro.dropMvCold, hotD = ro.dropMv;

        if( couple && cold > 0 && hotD > cold * 1.03 )
            res.findings.push_back( { "thermal.rail", "note",
                                      r->net + "'s copper runs up to " + Num( ro.copperMaxC, 2 ) + " C, so its drop is "
                                              + Num( R2( hotD ), 2 ) + " mV hot against " + Num( R2( cold ), 2 ) + " mV at "
                                              + Num( ambient ) + " C (" + Num( R2( 100 * ( hotD / cold - 1 ) ), 2 ) + " % more).",
                                      "" } );

        // the drop's own errors, one line per kind
        std::vector<std::string>                     ruleOrder;
        std::map<std::string, std::vector<const FINDING*>> byRule;

        for( const FINDING& fd : r->findings )
        {
            if( fd.level != "error" )
                continue;

            if( !byRule.count( fd.rule ) )
                ruleOrder.push_back( fd.rule );

            byRule[fd.rule].push_back( &fd );
        }

        for( const std::string& rule : ruleOrder )
        {
            const auto& l = byRule[rule];
            FINDING     f{ "thermal.rail", "warning",
                       l.size() == 1 ? r->net + ": " + l[0]->text
                                     : r->net + ": " + l[0]->text + " (and " + std::to_string( l.size() - 1 )
                                               + " more like it; Power Integrity lists them)",
                       "" };
            f.hasAt = l[0]->hasAt;
            f.at = l[0]->at;
            res.findings.push_back( f );
        }
    }

    // ---- the verdict
    for( const THERMAL_PART& p : shown )
    {
        std::string what = std::isfinite( p.junctionC )
                                   ? "its junction runs at " + Num( p.tempC, 2 ) + " C (" + Num( p.boardC, 2 ) + " C under it plus "
                                             + Num( p.watts ) + " W x " + Num( p.thetaJb ) + " K/W)"
                                   : "the board under it runs at " + Num( p.tempC, 2 ) + " C";
        std::string pw = p.watts > 0 ? " (" + Num( p.watts ) + " W)" : "";

        if( p.over )
        {
            FINDING f{ "thermal.part", "error",
                       p.ref + pw + ": " + what + ", over its " + Num( p.maxC ) + " C limit. Spread its heat: a pour on its "
                       "pads' net, thermal vias under its exposed pad to a plane, more copper on the inner layers, or airflow.",
                       "" };
            f.hasAt = true;
            f.at = p.at;
            res.findings.push_back( f );
        }
        else if( p.marginC < 10 )
        {
            FINDING f{ "thermal.part", "warning",
                       p.ref + ": " + what + ", within " + Num( p.marginC, 2 ) + " K of its " + Num( p.maxC ) + " C limit.", "" };
            f.hasAt = true;
            f.at = p.at;
            res.findings.push_back( f );
        }
    }

    if( hotC >= 130 )
    {
        FINDING f{ "thermal.board", "error",
                   "The board reaches " + Num( R2( hotC ), 2 ) + " C on " + res.maxLayer + " near (" + Num( res.maxAt.x, 2 ) + ", "
                           + Num( res.maxAt.y, 2 ) + "), over FR-4's 130 C glass transition.",
                   res.maxLayer };
        f.hasAt = true;
        f.at = res.maxAt;
        res.findings.push_back( f );
    }
    else if( hotC > boardMax )
    {
        FINDING f{ "thermal.board", "warning",
                   "The board reaches " + Num( R2( hotC ), 2 ) + " C on " + res.maxLayer + " near (" + Num( res.maxAt.x, 2 ) + ", "
                           + Num( res.maxAt.y, 2 ) + "), over the " + Num( boardMax ) + " C the laminate should stay under.",
                   res.maxLayer };
        f.hasAt = true;
        f.at = res.maxAt;
        res.findings.push_back( f );
    }

    std::vector<std::string> unpowered;

    for( const PHYS_FP& f : m.footprints )
    {
        if( !power.count( f.ref ) && reMatch( f.ref, R"(^(U|IC|Q|VR|REG|PS|M)\d)" ) )
            unpowered.push_back( f.ref );
    }

    if( !unpowered.empty() && !power.empty() )
    {
        std::string list;

        for( size_t i = 0; i < unpowered.size() && i < 8; i++ )
            list += ( i ? ", " : "" ) + unpowered[i];

        if( unpowered.size() > 8 )
            list += " and " + std::to_string( unpowered.size() - 8 ) + " more";

        res.findings.push_back( { "thermal.power", "note",
                                  "No power is known for " + list + ": they are taken as cold. Give it here, or a Power "
                                  "field on the part.",
                                  "" } );
    }

    if( !fixedTop || !fixedBot )
        res.assumed.push_back( ( airflow > 0 ? Num( airflow ) + " m/s of air" : std::string( "still air" ) ) + " at "
                               + Num( ambient ) + " C (convection and radiation: " + Num( R2( hTop ), 2 ) + " W/m2 K on top, "
                               + Num( R2( hBot ), 2 ) + " underneath)" );

    res.notes.push_back( "A part's case is taken as the board under its pads; its own body's convection is left out, "
                         "which errs hot." );

    res.ok = std::none_of( res.findings.begin(), res.findings.end(), []( const FINDING& f ) { return f.level == "error"; } );
    res.ambientC = ambient;
    res.maxC = R2( hotC );

    if( shown.size() > 60 )
        shown.resize( 60 );

    res.parts = shown;
    res.partsW = R3( partsW );
    res.copperW = R3( copperW );
    res.totalW = R3( partsW + copperW );
    res.toAirTopW = R3( toTop );
    res.toAirBottomW = R3( toBot );
    res.hTop = R2( hTop );
    res.hBottom = R2( hBot );
    res.airflowMs = airflow;
    res.couplingIterations = it;
    res.settled = settled;
    res.cellMm = h;
    res.unknowns = U;
    res.iterations = solverIt;
    res.stackup = m.stack.text;
    return res;
}


std::vector<std::string> ThermalSummary( const THERMAL_RESULT& r )
{
    std::vector<std::string> out;
    out.push_back( Num( r.totalW ) + " W in all (" + Num( r.partsW ) + " W from parts, " + Num( r.copperW )
                   + " W in the rails' copper) into "
                   + ( r.airflowMs > 0 ? Num( r.airflowMs ) + " m/s of air" : std::string( "still air" ) ) + " at "
                   + Num( r.ambientC ) + " C." );

    std::string at = r.hotspots.empty() || r.hotspots[0].nearRef.empty() ? "" : ", at " + r.hotspots[0].nearRef;
    out.push_back( "Hottest: " + Num( r.maxC, 2 ) + " C on " + r.maxLayer + " near (" + Num( r.maxAt.x, 2 ) + ", "
                   + Num( r.maxAt.y, 2 ) + ")" + at + "." );

    if( !r.parts.empty() )
    {
        const THERMAL_PART& p = r.parts[0];
        out.push_back( "Closest to its limit: " + p.ref + " at " + Num( p.tempC, 2 ) + " C of " + Num( p.maxC ) + " C ("
                       + Num( std::abs( p.marginC ), 2 ) + " K " + ( p.over ? "over" : "to spare" ) + ")." );
    }

    for( const THERMAL_RAIL_OUT& rl : r.rails )
    {
        if( rl.dropMvCold > 0 )
            out.push_back( rl.net + ": " + Num( rl.dropMv, 2 ) + " mV drop hot (" + Num( rl.dropMvCold, 2 )
                           + " mV cold), copper up to " + Num( rl.copperMaxC, 2 ) + " C." );
    }

    return out;
}

} // namespace ANALYSIS
