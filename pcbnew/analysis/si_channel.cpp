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

#include "si_channel.h"
#include "si_common.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <set>
#include <sstream>

namespace ANALYSIS
{

namespace
{

// ---------------------------------------------------------------- complex numbers, as si-channel.ts does them

struct CX
{
    double re = 0, im = 0;
};

CX cadd( CX a, CX b ) { return { a.re + b.re, a.im + b.im }; }
CX csub( CX a, CX b ) { return { a.re - b.re, a.im - b.im }; }
CX cmul( CX a, CX b ) { return { a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re }; }

CX cdiv( CX a, CX b )
{
    double d = b.re * b.re + b.im * b.im;

    if( d == 0 )
        d = 1e-300;

    return { ( a.re * b.re + a.im * b.im ) / d, ( a.im * b.re - a.re * b.im ) / d };
}

CX csqrt( CX a )
{
    double r = std::hypot( a.re, a.im );
    double re = std::sqrt( ( r + a.re ) / 2 );
    double s = a.im != 0 ? ( a.im > 0 ? 1 : -1 ) : 1;
    double im = s * std::sqrt( std::max( 0.0, ( r - a.re ) / 2 ) );
    return { re, im };
}

CX cexp( CX a )
{
    double e = std::exp( a.re );
    return { e * std::cos( a.im ), e * std::sin( a.im ) };
}

CX ccosh( CX a )
{
    CX p = cexp( a ), q = cexp( { -a.re, -a.im } );
    return { ( p.re + q.re ) / 2, ( p.im + q.im ) / 2 };
}

CX csinh( CX a )
{
    CX p = cexp( a ), q = cexp( { -a.re, -a.im } );
    return { ( p.re - q.re ) / 2, ( p.im - q.im ) / 2 };
}

double cabs( CX a ) { return std::hypot( a.re, a.im ); }

const CX ONE{ 1, 0 };
const CX ZERO{ 0, 0 };

constexpr double MU0 = 4e-7 * M_PI, RHO = 1.7241e-8;

using ABCD = std::array<CX, 4>;

// ---------------------------------------------------------------- the channel's transfer function

/// A line's ABCD at angular frequency w (per-unit-length R, L, G, C from its impedance, delay and loss).
ABCD lineAbcd( const TEDGE& e, double w, std::optional<double> zOverride )
{
    double len = std::max( 1e-9, e.len / 1000 );
    double z0 = zOverride ? *zOverride : e.z0;
    double v = len / std::max( 1e-18, e.td );
    double Lp = z0 / v, Cp = 1 / ( z0 * v );
    double f = w / ( 2 * M_PI );
    double rdc = e.rdc / len;
    double wid = std::max( 1e-5, ( std::isnan( e.w ) ? 0.2 : e.w ) / 1000 );
    double rac = e.what == "track" ? 1.3 * std::sqrt( M_PI * f * MU0 * RHO ) / wid : 0;
    double R = std::max( rdc, rac );
    double q = e.er > 1.001 ? std::max( 0.0, std::min( 1.0, ( e.er * ( e.eeff - 1 ) ) / ( e.eeff * ( e.er - 1 ) ) ) )
                            : 1;
    double G = w * Cp * e.tand * ( e.what == "via" ? 1 : q );
    CX     zs{ R, w * Lp }, yp{ G, w * Cp };
    CX     gamma = csqrt( cmul( zs, yp ) );
    CX     zc = w > 0 ? csqrt( cdiv( zs, yp ) ) : CX{ z0, 0 };
    CX     gl{ gamma.re * len, gamma.im * len };
    CX     ch = ccosh( gl ), sh = csinh( gl );
    return { ch, cmul( zc, sh ), cdiv( sh, zc ), ch };
}


CX seriesZ( const TEDGE& e, double w )
{
    if( e.C )
        return { e.R ? *e.R : 0, w > 0 ? -1 / ( w * *e.C ) : -1e12 };

    if( e.L )
        return { e.R && *e.R ? *e.R : 0.01, w * *e.L };

    return { std::max( 1e-3, e.R ? *e.R : 0 ), 0 };
}


/// Admittance of a pin's package and die (C_comp and an on-die termination) at its pad.
CX pinY( const PIN_MODEL& m, double w )
{
    CX ydie{ m.odt ? 1 / m.odt->R : 0, w * m.ccomp };
    CX zp{ m.rpkg, w * m.lpkg };
    ydie = cdiv( ydie, cadd( ONE, cmul( zp, ydie ) ) );
    return cadd( ydie, { 0, w * m.cpkg } );
}


struct OTHER
{
    int       node;
    PIN_MODEL model;
};


struct CHANNEL_ENDS
{
    const TOPOLOGY*         t;
    int                     driverNode, rxNode;
    PIN_MODEL               driver, rx;
    std::vector<OTHER>      others;
    std::map<int, double>   zodd;
    bool                    hasZodd = false;
    std::optional<double>   diffTerm;
};


/// H(f) = V(receiver die) / V(driver source, open circuit).
CX channelH( const CHANNEL_ENDS& c, double f )
{
    double          w = 2 * M_PI * std::max( f, 1.0 );
    const TOPOLOGY& t = *c.t;
    std::map<int, std::vector<int>> adj;

    for( size_t i = 0; i < t.edges.size(); i++ )
    {
        adj[t.edges[i].a].push_back( (int) i );
        adj[t.edges[i].b].push_back( (int) i );
    }

    std::map<int, CX> shunt;
    auto              addY = [&]( int n, CX y ) { shunt[n] = cadd( shunt.count( n ) ? shunt[n] : ZERO, y ); };

    for( const TLOAD& l : t.loads )
        addY( l.node, l.C   ? CX{ 0, w * *l.C }
                      : l.L ? cdiv( ONE, { 0.05, w * *l.L } )
                            : CX{ 1 / std::max( 0.01, l.R ? *l.R : 0 ), 0 } );

    for( const OTHER& o : c.others )
        addY( o.node, pinY( o.model, w ) );

    CX rxY = cadd( pinY( c.rx, w ), c.diffTerm ? CX{ 2 / *c.diffTerm, 0 } : ZERO );
    addY( c.rxNode, rxY );

    // the admittance looking away from the driver at every node: children first
    struct ORD
    {
        int n, parent, via;
    };

    std::vector<ORD> order;
    std::set<int>    seen = { c.driverNode };
    std::vector<ORD> stack = { { c.driverNode, -1, -1 } };

    while( !stack.empty() )
    {
        ORD x = stack.back();
        stack.pop_back();
        order.push_back( x );

        for( int ei : adj[x.n] )
        {
            const TEDGE& e = t.edges[ei];
            int          m = e.a == x.n ? e.b : e.a;

            if( seen.count( m ) )
                continue;

            seen.insert( m );
            stack.push_back( { m, x.n, ei } );
        }
    }

    std::map<int, CX>   Ydown;
    std::map<int, ABCD> abcd;

    for( int i = (int) order.size() - 1; i >= 0; i-- )
    {
        const ORD& x = order[i];
        CX         y = shunt.count( x.n ) ? shunt[x.n] : ZERO;

        for( int ei : adj[x.n] )
        {
            if( ei == x.via )
                continue;

            const TEDGE& e = t.edges[ei];
            int          m = e.a == x.n ? e.b : e.a;
            auto         yl = Ydown.find( m );

            if( yl == Ydown.end() )
                continue;

            std::optional<double> zo;

            if( c.hasZodd && c.zodd.count( ei ) )
                zo = c.zodd.at( ei );

            ABCD T = !e.series ? lineAbcd( e, w, zo ) : ABCD{ ONE, seriesZ( e, w ), ZERO, ONE };
            abcd[ei] = T;
            y = cadd( y, cdiv( cadd( T[2], cmul( T[3], yl->second ) ), cadd( T[0], cmul( T[1], yl->second ) ) ) );
        }

        Ydown[x.n] = y;
    }

    // the driver: its source through its output resistance onto the die, the package onto the pad
    CX     yPad = cadd( Ydown.count( c.driverNode ) ? Ydown[c.driverNode] : ZERO, { 0, w * c.driver.cpkg } );
    CX     zp{ c.driver.rpkg, w * c.driver.lpkg };
    CX     yDieLoad = cadd( { 0, w * c.driver.ccomp }, cdiv( yPad, cadd( ONE, cmul( zp, yPad ) ) ) );
    double ron = c.driver.ron ? *c.driver.ron : 30;
    CX     vDie = cdiv( ONE, cadd( ONE, cmul( { ron, 0 }, yDieLoad ) ) );
    CX     v = cdiv( vDie, cadd( ONE, cmul( zp, yPad ) ) );

    // down the path to the receiver
    std::optional<std::vector<PATH_STEP>> path = PathBetween( t, c.driverNode, c.rxNode );

    if( !path )
        return ZERO;

    for( const PATH_STEP& p : *path )
    {
        const TEDGE& e = t.edges[p.edge];
        int          child = p.fwd ? e.b : e.a;
        const ABCD&  T = abcd[p.edge];
        CX           yl = Ydown[child];
        v = cdiv( v, cadd( T[0], cmul( T[1], yl ) ) );
    }

    // the receiver's package onto its die
    CX ydie = cadd( { c.rx.odt ? 1 / c.rx.odt->R : 0, w * c.rx.ccomp }, c.diffTerm ? CX{ 2 / *c.diffTerm, 0 } : ZERO );
    return cdiv( v, cadd( ONE, cmul( { c.rx.rpkg, w * c.rx.lpkg }, ydie ) ) );
}

// ---------------------------------------------------------------- FFT

void fft( std::vector<double>& re, std::vector<double>& im, bool inverse )
{
    size_t n = re.size();

    for( size_t i = 1, j = 0; i < n; i++ )
    {
        size_t bit = n >> 1;

        for( ; j & bit; bit >>= 1 )
            j ^= bit;

        j ^= bit;

        if( i < j )
        {
            std::swap( re[i], re[j] );
            std::swap( im[i], im[j] );
        }
    }

    for( size_t len = 2; len <= n; len <<= 1 )
    {
        double a = ( 2 * M_PI / len ) * ( inverse ? 1 : -1 );
        double wr = std::cos( a ), wi = std::sin( a );

        for( size_t i = 0; i < n; i += len )
        {
            double cr = 1, ci = 0;

            for( size_t k = 0; k < len / 2; k++ )
            {
                double ur = re[i + k], ui = im[i + k];
                double xr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
                double xi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
                re[i + k] = ur + xr;
                im[i + k] = ui + xi;
                re[i + k + len / 2] = ur - xr;
                im[i + k + len / 2] = ui - xi;
                double t = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = t;
            }
        }
    }
}

// ---------------------------------------------------------------- Touchstone

struct TOUCHSTONE
{
    int                                    ports = 0;
    double                                 z0 = 50;
    std::vector<double>                    f;
    std::vector<std::vector<std::vector<CX>>> s;   ///< s[k][i][j] at f[k]
};


TOUCHSTONE parseTouchstone( const std::string& text, const std::string& name )
{
    TOUCHSTONE ts;
    std::vector<std::string> pm = RxMatch( name, R"(\.s(\d+)p$)" );
    ts.ports = pm.empty() ? 0 : std::atoi( pm[1].c_str() );
    double              unit = 1e9;
    std::string         fmt = "MA";
    std::vector<double> nums;
    std::istringstream  in( text );
    std::string         raw;

    while( std::getline( in, raw ) )
    {
        if( !raw.empty() && raw.back() == '\r' )
            raw.pop_back();

        size_t bang = raw.find( '!' );
        std::string line = bang == std::string::npos ? raw : raw.substr( 0, bang );
        line.erase( 0, line.find_first_not_of( " \t" ) );
        line.erase( line.find_last_not_of( " \t" ) + 1 );

        if( line.empty() )
            continue;

        if( line[0] == '#' )
        {
            std::istringstream       ws( Upper( line.substr( 1 ) ) );
            std::vector<std::string> t;
            std::string              w;

            while( ws >> w )
                t.push_back( w );

            for( size_t i = 0; i < t.size(); i++ )
            {
                const std::string& x = t[i];

                if( x == "HZ" )
                    unit = 1;
                else if( x == "KHZ" )
                    unit = 1e3;
                else if( x == "MHZ" )
                    unit = 1e6;
                else if( x == "GHZ" )
                    unit = 1e9;
                else if( x == "RI" || x == "MA" || x == "DB" )
                    fmt = x;
                else if( x == "R" && i + 1 < t.size() )
                {
                    double z = std::atof( t[++i].c_str() );
                    ts.z0 = z ? z : 50;
                }
            }

            continue;
        }

        if( line[0] == '[' )
        {
            std::vector<std::string> m = RxMatch( line, R"(^\[Number of Ports\]\s*(\d+))" );

            if( !m.empty() )
                ts.ports = std::atoi( m[1].c_str() );

            continue;
        }

        std::istringstream ws( line );
        std::string        w;

        while( ws >> w )
        {
            char*  end = nullptr;
            double v = std::strtod( w.c_str(), &end );

            if( end && *end == 0 && std::isfinite( v ) )
                nums.push_back( v );
        }
    }

    if( !ts.ports )
        throw TOPOLOGY_ERROR( "The Touchstone file's port count is not known: name it .s1p, .s2p or .s4p, or give it a "
                              "[Number of Ports] line." );

    int P = ts.ports;
    size_t per = 1 + 2 * P * P;

    for( size_t k = 0; k + per <= nums.size(); k += per )
    {
        ts.f.push_back( nums[k] * unit );
        std::vector<std::vector<CX>> m( P, std::vector<CX>( P ) );

        for( int q = 0; q < P * P; q++ )
        {
            double a = nums[k + 1 + 2 * q], b = nums[k + 2 + 2 * q];
            // 2-port files list S11 S21 S12 S22; larger ones row by row
            static const int I2[] = { 0, 1, 0, 1 }, J2[] = { 0, 0, 1, 1 };
            int i = P == 2 ? I2[q] : q / P, j = P == 2 ? J2[q] : q % P;
            CX  c = fmt == "RI" ? CX{ a, b }
                    : fmt == "MA" ? CX{ a * std::cos( b * M_PI / 180 ), a * std::sin( b * M_PI / 180 ) }
                                  : CX{ std::pow( 10, a / 20 ) * std::cos( b * M_PI / 180 ),
                                        std::pow( 10, a / 20 ) * std::sin( b * M_PI / 180 ) };
            m[i][j] = c;
        }

        ts.s.push_back( m );
    }

    if( ts.f.empty() )
        throw TOPOLOGY_ERROR( "The Touchstone file has no data rows." );

    return ts;
}


/// Two-port S (reference z0) to ABCD.
ABCD s2abcd( const std::vector<std::vector<CX>>& s, double z0 )
{
    CX s11 = s[0][0], s12 = s[0][1], s21 = s[1][0], s22 = s[1][1];
    CX two21 = cmul( { 2, 0 }, s21 );
    CX p = cmul( s12, s21 );
    CX A = cdiv( cadd( cmul( cadd( ONE, s11 ), csub( ONE, s22 ) ), p ), two21 );
    CX B = cmul( { z0, 0 }, cdiv( csub( cmul( cadd( ONE, s11 ), cadd( ONE, s22 ) ), p ), two21 ) );
    CX C = cmul( { 1 / z0, 0 }, cdiv( csub( cmul( csub( ONE, s11 ), csub( ONE, s22 ) ), p ), two21 ) );
    CX D = cdiv( cadd( cmul( csub( ONE, s11 ), cadd( ONE, s22 ) ), p ), two21 );
    return { A, B, C, D };
}


/// The differential two-port of a four-port (ports in+, out+, in-, out- as given, 1-based).
std::vector<std::vector<CX>> mixedMode( const std::vector<std::vector<CX>>& s, const std::vector<int>& p )
{
    int  a = p[0] - 1, b = p[1] - 1, c = p[2] - 1, d = p[3] - 1;
    auto dd = [&]( int i1, int i2, int j1, int j2 )
    {
        CX v = csub( cadd( s[i1][j1], s[i2][j2] ), cadd( s[i1][j2], s[i2][j1] ) );
        return CX{ v.re / 2, v.im / 2 };
    };
    return { { dd( a, c, a, c ), dd( a, c, b, d ) }, { dd( b, d, a, c ), dd( b, d, b, d ) } };
}


std::optional<std::vector<std::vector<CX>>> interpS( const TOUCHSTONE& ts, double f, const std::vector<int>* ports )
{
    const std::vector<double>& F = ts.f;

    if( f > F.back() )
        return std::nullopt;

    size_t k = 0;

    while( k + 2 < F.size() && F[k + 1] < f )
        k++;

    double den = F.size() < 2 ? 1 : F[k + 1] - F[k];
    double u = F.size() < 2 ? 0 : std::max( 0.0, std::min( 1.0, ( f - F[k] ) / ( den == 0 ? 1 : den ) ) );
    auto   at = [&]( size_t q ) { return ports && ts.ports == 4 ? mixedMode( ts.s[q], *ports ) : ts.s[q]; };
    auto   A = at( k ), B = at( std::min( F.size() - 1, k + 1 ) );

    for( size_t i = 0; i < A.size(); i++ )
        for( size_t j = 0; j < A[i].size(); j++ )
            A[i][j] = { A[i][j].re + ( B[i][j].re - A[i][j].re ) * u, A[i][j].im + ( B[i][j].im - A[i][j].im ) * u };

    return A;
}


/// H(f) of a Touchstone channel between the driver and the receiver models.
CX touchstoneH( const TOUCHSTONE& ts, double f, const PIN_MODEL& d, const PIN_MODEL& rx, const std::vector<int>* ports,
                bool diff )
{
    auto s = interpS( ts, f, ports );

    if( !s )
        return ZERO;

    double z0 = diff && ts.ports == 4 ? 2 * ts.z0 : ts.z0;
    ABCD   T = ts.ports == 1 ? ABCD{ ONE, ZERO, ZERO, ONE } : s2abcd( *s, z0 );
    double w = 2 * M_PI * std::max( f, 1.0 );
    CX     zs{ ( d.ron ? *d.ron : 30 ) * ( diff ? 2 : 1 ) + d.rpkg, w * d.lpkg };
    CX     yl = pinY( rx, w );
    CX     ylT = diff ? cadd( { yl.re / 2, yl.im / 2 }, { 0.01, 0 } ) : yl;
    // V2 / Vs = 1 / (A + B Yl + Zs (C + D Yl))
    return cdiv( ONE, cadd( cadd( T[0], cmul( T[1], ylT ) ), cmul( zs, cadd( T[2], cmul( T[3], ylT ) ) ) ) );
}

// ---------------------------------------------------------------- the eye

std::vector<uint8_t> prbs( int order, int n )
{
    static const std::map<int, std::pair<int, int>> taps = { { 7, { 7, 6 } },    { 9, { 9, 5 } },
                                                             { 11, { 11, 9 } },  { 15, { 15, 14 } },
                                                             { 23, { 23, 18 } }, { 31, { 31, 28 } } };
    auto it = taps.find( order );
    auto [a, b] = it == taps.end() ? taps.at( 7 ) : it->second;
    // (JavaScript's shifts are 32-bit)
    int32_t mask = (int32_t) ( ( 1u << a ) - 1 );
    int32_t s = mask;
    std::vector<uint8_t> out( n );

    for( int i = 0; i < n; i++ )
    {
        int32_t bit = ( ( s >> ( a - 1 ) ) ^ ( s >> ( b - 1 ) ) ) & 1;
        s = (int32_t) ( ( (uint32_t) s << 1 ) | (uint32_t) bit ) & mask;
        out[i] = (uint8_t) bit;
    }

    return out;
}


double qBer( double ber )
{
    double lo = 0, hi = 10;
    auto   erfc = []( double x )
    {
        double t = 1 / ( 1 + 0.5 * x );
        return t * std::exp( -x * x - 1.26551223
                             + t * ( 1.00002368
                                     + t * ( 0.37409196
                                             + t * ( 0.09678418
                                                     + t * ( -0.18628806
                                                             + t * ( 0.27886807
                                                                     + t * ( -1.13520398
                                                                             + t * ( 1.48851587
                                                                                     + t * ( -0.82215223
                                                                                             + t * 0.17087277 ) ) ) ) ) ) ) ) );
    };

    for( int i = 0; i < 60; i++ )
    {
        double m = ( lo + hi ) / 2;

        if( 0.5 * erfc( m / M_SQRT2 ) > ber )
            lo = m;
        else
            hi = m;
    }

    return ( lo + hi ) / 2;
}


std::vector<double> applyFfe( const std::vector<double>& p, const std::vector<double>& c, int spu )
{
    if( c.size() == 1 && c[0] == 1 )
        return p;

    double best = 0;

    for( double x : c )
        if( std::abs( x ) > std::abs( best ) )
            best = x;

    int    main = (int) ( std::find( c.begin(), c.end(), best ) - c.begin() );
    double sum = 0;

    for( double x : c )
        sum += std::abs( x );

    if( sum == 0 )
        sum = 1;

    std::vector<double> out( p.size(), 0.0 );

    for( size_t k = 0; k < c.size(); k++ )
    {
        long long sh = ( (long long) k - main ) * spu;
        double    g = c[k] / sum;

        for( long long i = 0; i < (long long) p.size(); i++ )
        {
            long long j = i - sh;

            if( j >= 0 && j < (long long) p.size() )
                out[i] += g * p[j];
        }
    }

    return out;
}


struct EYE
{
    double              score = 0, height = 0;
    int                 width = 0, centre = 0, cursor = 0;
    std::vector<double> ffe, dfe;
    double              levels[2] = { 0, 0 };
    double              isi = 0;
    int                 nx = 0, ny = 0;
    double              v0 = 0, v1 = 0;
    std::vector<uint32_t> counts;
};


/// The eye a bit pattern opens with a pulse response, FFE taps and a DFE: its height and width at the best phase.
EYE eyeOf( const std::vector<double>& p0, const std::vector<double>& ffe, int nDfe, double dfeLim,
           const std::vector<uint8_t>& bits, int spu, double swing )
{
    std::vector<double> p = applyFfe( p0, ffe, spu );
    int                 P = (int) p.size();
    int                 cur = 0;

    for( int i = 1; i < P; i++ )
        if( p[i] > p[cur] )
            cur = i;

    // the cursor: the middle of the pulse between its half-height points
    {
        double half = p[cur] / 2;
        int    a = cur, b = cur;

        while( a > 0 && p[a - 1] >= half )
            a--;

        while( b < P - 1 && p[b + 1] >= half )
            b++;

        int mid = (int) JsRound( ( a + b ) / 2.0 );

        if( b - a <= 1.5 * spu && p[mid] >= 0.8 * p[cur] )
            cur = mid;
    }

    double main = p[cur];
    int    pre = std::min( 5, cur / spu + 1 );
    int    post = 0;

    for( int k = 1; cur + k * spu < P && k < 400; k++ )
        if( std::abs( p[cur + k * spu] ) > 0.002 * std::abs( main ) )
            post = k;

    post = std::min( post + 1, (int) std::floor( ( P - cur - spu ) / (double) spu ) );

    std::vector<double> dfe( nDfe );

    for( int k = 0; k < nDfe; k++ )
    {
        double v = cur + ( k + 1 ) * spu < P ? p[cur + ( k + 1 ) * spu] : 0;
        dfe[k] = std::max( -dfeLim * main, std::min( dfeLim * main, v ) );
    }

    int                 nb = (int) bits.size();
    std::vector<double> lo1( spu, INFINITY ), hi0( spu, -INFINITY );
    const int           ny = 240, nx = 400;
    std::vector<uint32_t> counts( nx * ny, 0 );
    std::vector<double>   vals;

    auto sample = [&]( int n, int ph )
    {
        // ph in [-spu, spu): the time cur + ph samples after bit n's cursor
        double y = 0;

        for( int k = -pre; k <= post; k++ )
        {
            int b = n - k;

            if( b < 0 || b >= nb || !bits[b] )
                continue;

            int i = cur + ph + k * spu;

            if( i >= 0 && i < P )
                y += p[i];
        }

        // the DFE subtracts the earlier decisions over the whole bit (sample and hold)
        int own = ph < -spu / 2.0 ? n - 1 : ph < spu / 2.0 ? n : n + 1;

        for( int k = 0; k < (int) dfe.size(); k++ )
        {
            int b = own - 1 - k;

            if( b >= 0 && bits[b] )
                y -= dfe[k];
        }

        return y;
    };

    int warm = pre + post + 2;

    for( int n = warm; n < nb - 2; n++ )
    {
        for( int j = 0; j < spu; j++ )
        {
            int    ph = j - spu / 2;
            double y = sample( n, ph );

            if( bits[n] )
                lo1[j] = std::min( lo1[j], y );
            else
                hi0[j] = std::max( hi0[j], y );
        }

        if( n % 3 == 0 && vals.size() < 40000 )
            for( int j = 0; j < nx; j++ )
                vals.push_back( sample( n, j - spu ) );
    }

    double vmin = 0, vmax = 0;
    {
        size_t lim = std::min<size_t>( vals.size(), 20000 );
        double mn = 0, mx = swing * 0.5;

        for( size_t i = 0; i < lim; i++ )
        {
            mn = std::min( mn, vals[i] );
            mx = std::max( mx, vals[i] );
        }

        vmin = mn - 0.05 * swing;
        vmax = mx + 0.05 * swing;
    }

    auto yf = [&]( double y ) { return std::max( 0.0, std::min( ny - 1e-6, ( y - vmin ) / ( vmax - vmin ) * ny ) ); };
    std::vector<double> tr( 2 * spu + 1 );

    for( int n = warm, q = 0; n < nb - 2 && q < 2500; n++, q++ )
    {
        for( int j = 0; j <= 2 * spu; j++ )
            tr[j] = sample( n, j - spu );

        double prev = -1;

        for( int c = 0; c < nx; c++ )
        {
            // the column's phase in samples, and the value there between its two samples
            double x = ( ( c + 0.5 ) / nx ) * 2 * spu;
            int    j = std::min( 2 * spu - 1, (int) std::floor( x ) );
            double f = x - j;
            // a DFE's decision changes at the bit edges: the trace steps there, it is not joined
            int    ph = j - spu;
            bool   step = !dfe.empty() && ( ph == -spu / 2 - 1 || ph == spu / 2 - 1 ) && f > 0;
            double y = step ? ( f < 0.5 ? tr[j] : tr[j + 1] ) : tr[j] + ( tr[j + 1] - tr[j] ) * f;
            double cur2 = yf( y );
            double lo = prev < 0 ? cur2 : std::min( prev, cur2 ), hi = prev < 0 ? cur2 : std::max( prev, cur2 );

            for( int iy = (int) std::floor( lo ); iy <= (int) std::floor( hi ); iy++ )
                counts[iy * nx + c]++;

            prev = cur2;
        }
    }

    // a light blur (a scope's persistence)
    std::vector<uint32_t> blurred( nx * ny, 0 );

    for( int iy = 0; iy < ny; iy++ )
    {
        for( int c = 0; c < nx; c++ )
        {
            double acc = 0;

            for( int dy = -1; dy <= 1; dy++ )
            {
                for( int dx = -1; dx <= 1; dx++ )
                {
                    int y2 = iy + dy, x2 = c + dx;

                    if( y2 < 0 || y2 >= ny || x2 < 0 || x2 >= nx )
                        continue;

                    acc += counts[y2 * nx + x2] * ( dx == 0 && dy == 0 ? 4 : dx == 0 || dy == 0 ? 2 : 1 );
                }
            }

            blurred[iy * nx + c] = (uint32_t) JsRound( acc / 4 );
        }
    }

    std::vector<double> open( spu );

    for( int j = 0; j < spu; j++ )
        open[j] = lo1[j] - hi0[j];

    int jb = 0;

    for( int j = 1; j < spu; j++ )
        if( open[j] > open[jb] )
            jb = j;

    int a = jb, b = jb;

    if( open[jb] > 0 )
    {
        while( a > 0 && open[a - 1] > 0 )
            a--;

        while( b < spu - 1 && open[b + 1] > 0 )
            b++;
    }

    int width = open[jb] > 0 ? b - a + 1 : 0;

    // the sampling point: the middle of the eye's opening (where a CDR samples), and the height there
    if( width > 0 )
        jb = (int) JsRound( ( a + b ) / 2.0 );

    double height = std::max( 0.0, open[jb] );
    double isi = 0;

    for( int k = -pre; k <= post; k++ )
    {
        if( !k )
            continue;

        int i = cur + k * spu;

        if( i >= 0 && i < P )
            isi += std::abs( p[i] );
    }

    for( double d : dfe )
        isi -= std::abs( d );

    EYE e;
    e.score = height * std::max( 1, width );
    e.height = height;
    e.width = width;
    e.centre = jb - spu / 2;
    e.cursor = cur;
    e.ffe = ffe;
    e.dfe = dfe;
    e.levels[0] = hi0[jb];
    e.levels[1] = lo1[jb];
    e.isi = std::max( 0.0, isi );
    e.nx = nx;
    e.ny = ny;
    e.v0 = vmin;
    e.v1 = vmax;
    e.counts = std::move( blurred );
    return e;
}


struct SNODE
{
    bool               list = false;
    std::string        atom;
    std::vector<SNODE> kids;
};

} // namespace

// ---------------------------------------------------------------- IBIS-AMI parameters

AMI_PARAMS AmiParams( const std::string& aText )
{
    // comments (| to the end of the line) out, then the tokens: parentheses, quoted strings, words
    std::string text;
    bool        comment = false;

    for( char c : aText )
    {
        if( c == '|' )
            comment = true;
        else if( c == '\n' )
            comment = false;

        if( !comment )
            text += c;
    }

    std::vector<std::string> toks;

    for( size_t i = 0; i < text.size(); )
    {
        char c = text[i];

        if( c == '(' || c == ')' )
        {
            toks.push_back( std::string( 1, c ) );
            i++;
        }
        else if( c == '"' )
        {
            size_t e = text.find( '"', i + 1 );

            if( e == std::string::npos )
            {
                // an unclosed quote: the rest as a word (as the web editor's tokens read it)
                size_t k = i;

                while( k < text.size() && !std::isspace( (unsigned char) text[k] ) && text[k] != '(' && text[k] != ')' )
                    k++;

                toks.push_back( text.substr( i, k - i ) );
                i = k;
                continue;
            }

            toks.push_back( text.substr( i, e - i + 1 ) );
            i = e + 1;
        }
        else if( std::isspace( (unsigned char) c ) )
        {
            i++;
        }
        else
        {
            size_t k = i;

            while( k < text.size() && !std::isspace( (unsigned char) text[k] ) && text[k] != '(' && text[k] != ')' )
                k++;

            toks.push_back( text.substr( i, k - i ) );
            i = k;
        }
    }

    size_t                     ti = 0;
    std::function<SNODE()>     read = [&]() -> SNODE
    {
        SNODE n;

        if( ti >= toks.size() )
            return n;

        std::string t = toks[ti++];

        if( t == "(" )
        {
            n.list = true;

            while( ti < toks.size() && toks[ti] != ")" )
                n.kids.push_back( read() );

            ti++;
            return n;
        }

        n.atom = t.size() >= 2 && t[0] == '"' ? t.substr( 1, t.size() - 2 ) : t;
        return n;
    };

    std::vector<SNODE> root;

    while( ti < toks.size() )
        root.push_back( read() );

    AMI_PARAMS out;
    auto&      params = out.params;

    auto toNum = []( const std::string& s, double& v )
    {
        // Number(): white space around a decimal number, "" is 0
        std::string t = s;
        t.erase( 0, t.find_first_not_of( " \t\r\n" ) );
        t.erase( t.find_last_not_of( " \t\r\n" ) + 1 );

        if( t.empty() )
        {
            v = 0;
            return true;
        }

        char* end = nullptr;
        v = std::strtod( t.c_str(), &end );
        return end && *end == 0 && std::isfinite( v ) && t.find_first_of( "xXpP" ) == std::string::npos;
    };

    auto valueOf = [&]( const SNODE& node, std::variant<double, std::string>& out2 )
    {
        for( const char* k : { "Value", "Default", "Typ" } )
        {
            for( const SNODE& c : node.kids )
            {
                if( c.list && !c.kids.empty() && !c.kids[0].list && c.kids[0].atom == k )
                {
                    std::string s = c.kids.size() > 1 && !c.kids[1].list ? c.kids[1].atom : "";
                    double      n;

                    if( c.kids.size() > 1 && toNum( s, n ) )
                        out2 = n;
                    else
                        out2 = s;

                    return true;
                }
            }
        }

        for( const SNODE& c : node.kids )
        {
            if( c.list && !c.kids.empty() && !c.kids[0].list
                && ( c.kids[0].atom == "Range" || c.kids[0].atom == "List" ) )
            {
                std::string s = c.kids.size() > 1 && !c.kids[1].list ? c.kids[1].atom : "";
                double      n;

                if( c.kids.size() > 1 && toNum( s, n ) )
                    out2 = n;
                else
                    out2 = s;

                return true;
            }
        }

        return false;
    };

    std::function<void( const SNODE&, std::vector<std::string> )> walk =
            [&]( const SNODE& node, std::vector<std::string> path )
    {
        if( !node.list )
            return;

        std::string name = !node.kids.empty() && !node.kids[0].list ? node.kids[0].atom : "";
        std::variant<double, std::string> v;
        bool                              nested = false;

        for( size_t i = 1; i < node.kids.size(); i++ )
            if( node.kids[i].list && node.kids[i].kids.size() > 1 && node.kids[i].kids[1].list )
                nested = true;

        path.push_back( name );

        if( valueOf( node, v ) && !nested )
        {
            std::string key = path.size() >= 2 ? path[path.size() - 2] + "." + path.back() : path.back();
            auto        it = std::find_if( params.begin(), params.end(), [&]( auto& p ) { return p.first == key; } );

            if( it != params.end() )
                it->second = v;
            else
                params.push_back( { key, v } );
        }

        for( size_t i = 1; i < node.kids.size(); i++ )
            walk( node.kids[i], path );
    };

    for( const SNODE& r : root )
        walk( r, {} );

    bool anyKey = false;
    auto hasKey = [&]( const char* re )
    {
        for( auto& [k, v] : params )
            if( Rx( k, re ) )
                return true;

        return false;
    };

    std::string nm = !root.empty() && root[0].list && !root[0].kids.empty() && !root[0].kids[0].list
                             ? root[0].kids[0].atom
                             : "";
    (void) anyKey;
    out.kind = Rx( nm, "tx" )                                                      ? "tx"
               : Rx( nm, "rx" )                                                    ? "rx"
               : hasKey( "dfe|ctle" )                                              ? "rx"
               : hasKey( R"(tx|transmit|ffe|de.?emph|pre.?shoot|tap)" )            ? "tx"
                                                                                   : "unknown";

    // Tx taps: tap-1 / tap0 / tap1 ..., tx_tap_m1, c(-1)
    std::map<int, double> taps;

    for( auto& [k, v] : params )
    {
        if( !std::holds_alternative<double>( v ) )
            continue;

        double      x = std::get<double>( v );
        size_t      dot = k.rfind( '.' );
        std::string key = dot == std::string::npos ? k : k.substr( dot + 1 );
        std::vector<std::string> m = RxMatch( key, R"(^(?:tx_?)?(?:tap|c)[_ (]*(m|-|minus)?(\d+)\)?$)" );

        if( m.empty() )
            m = RxMatch( key, R"(^tap_?(pre|post)(\d*)$)" );

        if( !m.empty() && !Rx( k, "dfe" ) )
        {
            int idx = m[2].empty() ? 1 : std::atoi( m[2].c_str() );

            if( Rx( m[1], "m|-|minus|pre" ) )
                idx = -idx;

            taps[idx] = x;
        }

        if( Rx( k, R"(ctle.*(db|peak|boost|gain)|(peak|boost).*db)" ) )
            out.ctleDb = std::abs( x );

        if( Rx( k, R"(dfe.*(taps|ntap|num))" ) )
            out.dfeTaps = std::max( 0, (int) JsRound( x ) );

        if( Rx( k, R"(dfe.*(limit|max))" ) )
            out.dfeLimit = std::abs( x );
    }

    if( taps.size() >= 2 )
    {
        std::vector<double> ffe;

        for( auto& [k, v] : taps )
            ffe.push_back( v );

        out.ffe = ffe;

        if( out.kind == "unknown" )
            out.kind = "tx";
    }

    if( !out.dfeTaps && hasKey( "dfe" ) )
    {
        int n = 0;

        for( auto& [k, v] : params )
            if( Rx( k, R"(dfe.*tap\d|dfe\.tap)" ) )
                n++;

        out.dfeTaps = n ? n : 4;
    }

    // the executable model's file, if it names one (the first word that ends .dll or .so, three levels deep)
    std::function<void( const SNODE&, int )> findExe = [&]( const SNODE& n, int depth )
    {
        if( !out.executable.empty() )
            return;

        if( !n.list )
        {
            if( Rx( n.atom, R"(\.(dll|so)$)" ) )
                out.executable = n.atom;

            return;
        }

        if( depth > 3 )
            return;

        for( const SNODE& c : n.kids )
            findExe( c, depth + 1 );
    };

    for( const SNODE& r : root )
        findExe( r, r.list ? 1 : 0 );

    std::string decl;
    bool        hasFfe = out.ffe.has_value(), hasCtle = out.ctleDb.has_value();

    if( hasFfe )
        decl += "FFE taps";

    if( hasCtle )
        decl += std::string( hasFfe ? ", " : "" ) + "CTLE peaking";

    if( out.dfeTaps && *out.dfeTaps )
        decl += std::string( hasFfe || hasCtle ? ", " : "" ) + "DFE tap count";

    std::string note = "The .ami file's executable model"
                       + ( out.executable.empty() ? std::string() : " (" + out.executable + ")" )
                       + " cannot run here: its declared " + decl + " set the built-in equalisers instead.";
    size_t at = note.find( " declared  set" );

    if( at != std::string::npos )
        note.replace( at, std::string( " declared  set" ).size(), " parameters set" );

    out.notes.push_back( note );
    return out;
}

// ---------------------------------------------------------------- the eye at the receiver

static const std::map<std::string, EYE_MASK>& masks()
{
    static const std::map<std::string, EYE_MASK> M = {
        { "usb2", { 150, 0.3, "USB 2.0 high-speed receiver: 150 mV differential (its squelch threshold), 0.3 UI" } },
        { "usb3", { 100, 0.3, "USB 3.2 Gen 1 receiver after the reference CTLE (rounded)" } },
        { "pcie", { 25, 0.3, "PCIe 3.0 receiver latch after equalisation" } },
        { "hdmi", { 150, 0.4, "HDMI 1.4 TMDS sink (rounded)" } },
        { "sata", { 240, 0.4, "SATA 6 Gb/s receiver (rounded)" } },
        { "ddr3", { 350, 0.15, "DDR3 AC175 input levels with tDS + tDH (no derating)" } },
        { "ddr4", { 136, 0.2, "DDR4-2400 DQ receiver mask (VdIVW, TdIVW)" } },
        { "lpddr4", { 140, 0.22, "LPDDR4 DQ receiver mask (rounded)" } },
        { "ethernet", { 200, 0.4, "1000BASE-T receiver (rounded)" } },
        { "mipi", { 70, 0.4, "MIPI D-PHY HS receiver (rounded)" } },
        { "lvds", { 100, 0.4, "LVDS receiver threshold ±100 mV" } },
    };
    return M;
}


void RateInterface( const std::string& net, std::string& name, std::optional<double>& rate )
{
    std::string u = Upper( Bare( net ) );
    struct ROW
    {
        const char* re;
        const char* name;
        double      rate;
    };
    static const ROW rows[] = {
        { R"(PCIE|PERP|PETP|PER[NP]\d|PET[NP]\d)", "pcie", 8 },
        { R"(USB3|SSTX|SSRX|SS_?TX|SS_?RX)", "usb3", 5 },
        { R"(^(?!.*(CC\d|SBU|VBUS|_ID$|PWR|_EN|FLT|OC|DET|VCONN|_SEL)).*(USB|_D[PN]$|_DP$|_DM$|(^|[^A-Z])D[+-]$|\dD[+-]$))",
          "usb2", 0.48 },
        { "HDMI|TMDS", "hdmi", 3.4 },
        { "SATA", "sata", 6 },
        { "DDR4|LPDDR4", "ddr4", 2.4 },
        { R"(DQ\d|DQS|DM\d|DDR)", "ddr3", 1.6 },
        { "ETH|MDI|RGMII|RMII", "ethernet", 0.25 },
        { "MIPI|CSI|DSI", "mipi", 1.5 },
        { "LVDS", "lvds", 1 },
    };

    for( const ROW& r : rows )
    {
        if( Rx( u, r.re, false ) )
        {
            name = r.name;

            if( name == "ddr4" && Rx( u, "LPDDR4", false ) )
                name = "lpddr4";

            rate = r.rate;
            return;
        }
    }

    name.clear();
    rate.reset();
}


EYE_RESULT SiChannel( const PHYSICS* m, const CHANNEL_OPTIONS& o )
{
    EYE_RESULT                       out;
    std::vector<std::string>&        notes = out.notes;
    std::vector<EYE_RESULT::FINDING>& findings = out.findings;
    IFACE                            ifc = IfaceDefaults( o.net );
    std::string                      ifaceName;
    std::optional<double>            ifaceRate;
    RateInterface( o.net, ifaceName, ifaceRate );
    std::optional<double> given = o.rateGbps && *o.rateGbps > 0 ? o.rateGbps : std::nullopt;

    if( !given && !ifaceRate )
        throw TOPOLOGY_ERROR( Bare( o.net )
                              + " is not a serial link this knows by its name (USB, PCIe, HDMI, SATA, Ethernet, DDR, "
                                "MIPI, LVDS ...): give its line rate (rate_gbps) for an eye." );

    double      rate = ( given ? *given : *ifaceRate ) * 1e9;
    double      UI = 1 / rate;
    std::string driverName = !o.driver.empty() ? o.driver : "driver";
    std::string rxName = !o.receiver.empty() ? o.receiver : "receiver";
    std::optional<double> routeMm, routeNs;
    bool        diff = false;
    PIN_MODEL   md, mrx;

    auto spec = [&]( const std::string& name, const std::string& ref ) -> const PIN_SPEC&
    {
        static const PIN_SPEC none;

        for( const std::string& k : { name, ref, std::string( "*" ) } )
        {
            auto it = o.models.find( k );

            if( it != o.models.end() )
                return it->second;
        }

        return none;
    };

    auto mk = [&]( const std::string& name, const std::string& ref, const std::string& pad )
    {
        const PIN_SPEC& s = spec( name, ref );
        PIN_MODEL       d = DefaultPin( name, s, ifc );

        if( !s.ibis )
            return d;

        PIN_SPEC s2 = s;

        if( s2.corner.empty() )
            s2.corner = o.corner;

        return IbisPin( name, s2, pad, d );
    };

    std::optional<TOUCHSTONE> ts;
    std::vector<int>          tsPorts;
    std::optional<TOPOLOGY>   topo;
    CHANNEL_ENDS              ce;

    if( !o.touchstone.empty() )
    {
        ts = parseTouchstone( o.touchstone, o.touchstoneName );
        diff = ts->ports == 4 && o.diff.value_or( true );
        md = mk( driverName, driverName, "" );
        mrx = mk( rxName, rxName, "" );

        if( ts->ports == 4 )
            tsPorts = !o.ports.empty() ? o.ports : std::vector<int>{ 1, 2, 3, 4 };

        if( ts->ports == 4 && o.ports.empty() )
            notes.push_back( "Four-port channel: ports 1 and 3 taken as the pair's input, 2 and 4 as its output (pass "
                             "ports to change that)." );

        if( ts->ports == 1 )
            throw TOPOLOGY_ERROR( "A one-port Touchstone file is a reflection only: the channel needs a two-port (or a "
                                  "four-port pair)." );

        notes.push_back( "Channel from " + o.touchstoneName + ": " + std::to_string( ts->ports ) + "-port, "
                         + Js( JR2( ts->f.front() / 1e9 ) ) + " to " + Js( JR2( ts->f.back() / 1e9 ) )
                         + " GHz; nothing is passed above its last frequency." );

        if( ts->f.back() < rate )
            findings.push_back( { "warning", "The Touchstone file stops at " + Js( JR2( ts->f.back() / 1e9 ) )
                                                     + " GHz, under the line rate's " + Js( JR2( rate / 1e9 ) )
                                                     + " GHz: the eye leaves out what happens above it." } );
    }
    else
    {
        if( !m )
            throw TOPOLOGY_ERROR( "No board to read the channel from." );

        topo = NetTopology( *m, o.net );
        const TOPOLOGY& t = *topo;
        ENDS ends = PickEnds( t, o.driver, !o.receiver.empty() ? std::vector<std::string>{ o.receiver }
                                                               : std::vector<std::string>() );
        std::set<int> reach = Reached( t, ends.driver.node );
        const TPIN*   rxPin = nullptr;

        for( const TPIN& r : ends.receivers )
            if( reach.count( r.node ) )
            {
                rxPin = &r;
                break;
            }

        if( !rxPin )
            throw TOPOLOGY_ERROR( "No receiver is joined to " + ends.driver.name
                                  + " by the routing: finish the route first." );

        driverName = ends.driver.name;
        rxName = rxPin->name;
        out.sections = NetSections( t, ends.driver.node, { { rxPin->node, rxPin->name } } );
        md = mk( ends.driver.name, ends.driver.ref, ends.driver.padNumber );
        mrx = mk( rxPin->name, rxPin->ref, rxPin->padNumber );

        // the interface's default termination is at the receiver only
        for( const TPIN& r : ends.receivers )
        {
            if( &r == rxPin || !reach.count( r.node ) )
                continue;

            PIN_MODEL x = mk( r.name, r.ref, r.padNumber );

            if( !x.ibis )
                x.odt.reset();

            ce.others.push_back( { r.node, x } );
        }

        auto       path = PathBetween( t, ends.driver.node, rxPin->node );
        PATH_DELAY pd = PathDelay( t, *path );
        routeMm = JR2( pd.len );
        routeNs = JR3( pd.td * 1e9 );
        std::string pn = PartnerNet( *m, t.nets[0] );
        diff = o.diff.value_or( true ) && !pn.empty();

        if( diff )
        {
            out.partner = Bare( pn );
            ce.hasZodd = true;
            RUN_OPTIONS ro;
            ro.only = { pn };
            ro.hasOnly = true;
            ro.maxGap = 1.5;
            std::vector<COUPLED_RUN>      runs = CoupledRuns( *m, { t.nets[0] }, ro );
            std::map<std::string, double> gapOf;

            for( const COUPLED_RUN& r : runs )
                gapOf[r.layer] = std::min( gapOf.count( r.layer ) ? gapOf[r.layer] : INFINITY, r.gap );

            for( size_t i = 0; i < t.edges.size(); i++ )
            {
                const TEDGE& e = t.edges[i];

                if( e.what != "track" || e.layer.empty() || !gapOf.count( e.layer ) )
                    continue;

                std::optional<TRACE> tr = TraceOn( t.stackup, e.layer );

                if( tr )
                    ce.zodd[(int) i] = Zdiff( *tr, e.w, gapOf[e.layer] ) / 2;
            }

            ce.diffTerm = 100;
            notes.push_back( Bare( t.nets[0] ) + " / " + out.partner
                             + " as a differential pair: the tracks at their odd-mode impedance where they run "
                               "together, 100 Ω across the receiver, the swing doubled." );

            if( runs.empty() )
                findings.push_back( { "warning", Bare( t.nets[0] ) + " and " + out.partner
                                                         + " do not run together anywhere: the pair is not coupled." } );
        }

        ce.t = &t;
        ce.driverNode = ends.driver.node;
        ce.rxNode = rxPin->node;
        ce.driver = md;
        ce.rx = mrx;

        if( diff )
            ce.rx.odt.reset();

        notes.insert( notes.end(), t.notes.begin(), t.notes.end() );
    }

    auto H = [&]( double f ) -> CX
    {
        if( ts )
            return touchstoneH( *ts, f, md, mrx, tsPorts.empty() ? nullptr : &tsPorts, diff );

        return channelH( ce, f );
    };

    double swing = ( diff ? 2 : 1 ) * md.vdd;

    // the receiver's own termination (a pair's is the 100 ohm across it): it sets the levels the eye sits at
    std::optional<ODT> rxTerm;

    if( !diff )
        rxTerm = mrx.odt;

    out.termination = diff ? "100 Ω across the pair"
                      : rxTerm ? Js( JR2( rxTerm->R ) ) + " Ω on die to " + Js( JR2( rxTerm->to ) ) + " V"
                               : "unterminated";

    if( rxTerm )
        notes.push_back( rxName + " is terminated on die: " + Js( JR2( rxTerm->R ) ) + " Ω to " + Js( JR2( rxTerm->to ) )
                         + " V (models odt / odt_to set it; odt 0 takes it off)." );

    if( !md.ibis )
        notes.push_back( driverName + " has no IBIS model: a " + ifc.name + " driver (" + Js( JR2( md.vdd ) )
                         + " V swing, " + Js( md.ron ? *md.ron : 30 ) + " Ω, " + Js( JR2( md.rise * 0.8 * 1e9 ) )
                         + " ns edge)." );

    // equalisers from the .ami files, then the arguments
    if( !o.txAmi.empty() )
    {
        out.amiTx = AmiParams( o.txAmi );
        notes.insert( notes.end(), out.amiTx->notes.begin(), out.amiTx->notes.end() );
    }

    if( !o.rxAmi.empty() )
    {
        out.amiRx = AmiParams( o.rxAmi );
        notes.insert( notes.end(), out.amiRx->notes.begin(), out.amiRx->notes.end() );
    }

    const int spu = 32;
    double    dt = UI / spu;
    double    span = std::max( 64 * UI, 6 * ( ( routeNs ? *routeNs : 1 ) * 1e-9 ) + 32 * UI );
    int       N = 1;

    while( N * dt < span )
        N <<= 1;

    N = std::min( N, 1 << 16 );
    double Tw = N * dt;
    double trise = std::max( md.rise * 0.8, 0.05 * UI );
    double fNyq = rate / 2;

    // H on the FFT's grid
    std::vector<CX> Hk;

    for( int k = 0; k <= N / 2; k++ )
        Hk.push_back( H( k / Tw ) );

    auto ctleH = [&]( double f, double db ) -> CX
    {
        if( db <= 0 )
            return ONE;

        double fp1 = fNyq, fp2 = 4 * fNyq, fz = fp1 / std::pow( 10, db / 20 );
        auto   j = [&]( double x ) { return CX{ 1, f / x }; };
        return cdiv( j( fz ), cmul( j( fp1 ), j( fp2 ) ) );
    };

    auto sinc = []( double x ) { return std::abs( x ) < 1e-12 ? 1 : std::sin( M_PI * x ) / ( M_PI * x ); };

    auto pulseFor = [&]( double db )
    {
        std::vector<double> re( N, 0.0 ), im( N, 0.0 );

        for( int k = 0; k <= N / 2; k++ )
        {
            double f = k / Tw;
            CX     X = cmul( { swing * UI * sinc( f * UI ) * sinc( f * trise ), 0 },
                             cexp( { 0, -M_PI * f * ( UI + trise ) } ) );
            CX     Y = cmul( cmul( Hk[k], ctleH( f, db ) ), X );
            re[k] = Y.re;
            im[k] = Y.im;

            if( k > 0 && k < N / 2 )
            {
                re[N - k] = Y.re;
                im[N - k] = -Y.im;
            }
        }

        fft( re, im, true );
        std::vector<double> p( N );

        for( int i = 0; i < N; i++ )
            p[i] = re[i] / Tw;

        return p;
    };

    std::vector<std::vector<double>> presets;

    if( o.ffeAuto )
        presets = { { 1 }, { 0.875, -0.125 }, { 0.8, -0.2 }, { 0.75, -0.25 }, { -0.1, 0.8, -0.1 }, { -0.083, 0.75, -0.167 } };
    else
        presets = { o.ffe ? *o.ffe : out.amiTx && out.amiTx->ffe ? *out.amiTx->ffe : std::vector<double>{ 1 } };

    std::vector<double> ctles;

    if( o.ctleAuto )
        for( int i = 0; i < 19; i++ )
            ctles.push_back( i );
    else
        ctles = { o.ctleDb ? *o.ctleDb : out.amiRx && out.amiRx->ctleDb ? *out.amiRx->ctleDb : 0 };

    int nDfe = std::max( 0, std::min( 12, o.dfeTaps          ? *o.dfeTaps
                                          : out.amiRx && out.amiRx->dfeTaps ? *out.amiRx->dfeTaps
                                                                            : 0 ) );
    double dfeLim = o.dfeLimit ? *o.dfeLimit : out.amiRx && out.amiRx->dfeLimit ? *out.amiRx->dfeLimit : 0.5;
    std::vector<uint8_t> bits =
            prbs( o.prbs ? *o.prbs : ( rate > 5e9 ? 15 : 9 ), std::max( 256, std::min( 20000, o.bits ? *o.bits : 4000 ) ) );

    std::optional<EYE>  best;
    std::vector<double> bestP;
    double              bestDb = 0;

    for( double db : ctles )
    {
        std::vector<double> p0 = pulseFor( db );

        for( const std::vector<double>& c : presets )
        {
            EYE r = eyeOf( p0, c, nDfe, dfeLim, bits, spu, swing );

            if( !best || r.score > best->score * 1.0001 )
            {
                best = std::move( r );
                bestP = p0;
                bestDb = db;
            }
        }
    }

    const EYE& e = *best;

    // insertion loss: |H| normalised to its low-frequency value, at the Nyquist frequency
    double h0 = cabs( Hk[1] );

    double offset = rxTerm ? rxTerm->to * std::max( 0.0, 1 - h0 ) : 0;

    if( h0 == 0 )
        h0 = 1;

    int    iN = std::min( N / 2, (int) JsRound( fNyq * Tw ) );
    double loss = -20 * std::log10( std::max( 1e-9, cabs( Hk[iN] ) / h0 ) );
    int    kMax = std::min( N / 2, (int) JsRound( 2 * rate * Tw ) );
    int    step = std::max( 1, kMax / 200 );

    for( int k = 1; k <= kMax; k += step )
    {
        out.insertion.fGhz.push_back( JR3( k / Tw / 1e9 ) );
        out.insertion.db.push_back( JsRound( 20 * std::log10( std::max( 1e-9, cabs( Hk[k] ) / h0 ) ) * 100 ) / 100 );
    }

    double ber = o.ber ? *o.ber : 1e-12;
    double Q = qBer( ber );
    double rj = ( o.rjPs ? *o.rjPs : ( rate > 5e9 ? 1 : 3 ) ) * 1e-12;
    double dj = ( o.djUi ? *o.djUi : 0.05 ) * UI;
    double noise = ( o.noiseMv ? *o.noiseMv : 2 ) / 1000;
    double hBer = e.height - 2 * Q * noise;
    double wBer = e.width * dt - 2 * Q * rj - dj;

    EYE_MASK mask;

    if( o.mask )
        mask = *o.mask;
    else
    {
        std::string key = !o.maskName.empty() ? o.maskName : ifaceName;
        auto        it = masks().find( key );

        if( it != masks().end() )
            mask = it->second;
        else
            mask = { JsRound( swing * 100 ), 0.3,
                     "10 % of the swing and 0.3 UI (no mask is known for this interface: pass mask)" };
    }

    bool pass = hBer * 1000 >= mask.heightMv && wBer / UI >= mask.widthUi;

    if( !pass )
        findings.push_back( { "error", "The eye at " + rxName + " is " + Js( JsRound( hBer * 1000 ) ) + " mV by "
                                               + Js( JR2( wBer / UI ) ) + " UI at BER " + Js( ber ) + ": the mask needs "
                                               + Js( mask.heightMv ) + " mV by " + Js( mask.widthUi ) + " UI ("
                                               + mask.source + ")." } );

    if( loss > 20 )
        findings.push_back( { "warning", "The channel loses " + Js( JR2( loss ) ) + " dB at Nyquist ("
                                                 + Js( JR2( fNyq / 1e9 ) )
                                                 + " GHz): more than an unequalised receiver can open; use the CTLE "
                                                   "and DFE (ctle_db: \"auto\", dfe_taps)." } );

    if( e.width == 0 )
        findings.push_back( { "error", "The eye is closed: no sampling phase separates the ones from the zeros." } );

    // the pulse response, around the cursor
    std::vector<double> p = applyFfe( bestP, e.ffe, spu );
    int                 cur = e.cursor;
    int                 from = std::max( 0, cur - 4 * spu ), to = std::min( (int) p.size(), cur + 24 * spu );

    for( int i = from; i < to; i += 2 )
    {
        out.pulse.tPs.push_back( JsRound( ( i - cur ) * dt * 1e13 ) / 10 );
        out.pulse.v.push_back( JsRound( p[i] * 1e5 ) / 1e5 );
    }

    out.net = Bare( o.net );
    out.driver = driverName;
    out.receiver = rxName;
    out.rateGbps = JR3( rate / 1e9 );
    out.uiPs = JsRound( UI * 1e13 ) / 10;
    out.differential = diff;
    out.source = ts ? "touchstone" : "routing";
    out.lossDbNyquist = JR2( loss );
    out.routeMm = routeMm;
    out.routeNs = routeNs;

    for( double x : e.ffe )
        out.equalisation.ffe.push_back( JR3( x ) );

    out.equalisation.ctleDb = bestDb;

    for( double x : e.dfe )
        out.equalisation.dfe.push_back( JsRound( x * 1e4 ) / 1e4 );

    out.eye.heightMv = JsRound( e.height * 1000 );
    out.eye.widthUi = JR3( e.width * dt / UI );
    out.eye.widthPs = JsRound( e.width * dt * 1e13 ) / 10;
    out.eye.heightAtBerMv = JsRound( hBer * 1000 );
    out.eye.widthAtBerUi = JR3( std::max( 0.0, wBer / UI ) );
    out.eye.centrePs = JsRound( e.centre * dt * 1e13 ) / 10;
    out.eye.level[0] = JsRound( e.levels[0] * 1000 );
    out.eye.level[1] = JsRound( e.levels[1] * 1000 );
    out.mask = mask;
    out.pass = pass;
    out.marginHeightMv = JsRound( hBer * 1000 - mask.heightMv );
    out.marginWidthUi = JR3( wBer / UI - mask.widthUi );
    out.interfaceName = ifc.name;
    out.offsetMv = JsRound( offset * 1000 );
    out.pulse.cursorPs = JsRound( cur * dt * 1e13 ) / 10;
    out.pulse.mainMv = JsRound( p[cur] * 1000 );
    out.pulse.isiMv = JsRound( e.isi * 1000 );
    out.density.nx = e.nx;
    out.density.ny = e.ny;
    out.density.v0 = e.v0;
    out.density.v1 = e.v1;
    out.density.counts = e.counts;
    return out;
}


std::vector<std::string> ChannelSummary( const EYE_RESULT& r )
{
    std::string eqs;
    auto        add = [&]( const std::string& s )
    {
        if( !s.empty() )
            eqs += ( eqs.empty() ? "" : ", " ) + s;
    };

    if( r.equalisation.ffe.size() > 1 )
    {
        std::string s = "FFE ";

        for( size_t i = 0; i < r.equalisation.ffe.size(); i++ )
            s += ( i ? " / " : "" ) + Js( r.equalisation.ffe[i] );

        add( s );
    }

    if( r.equalisation.ctleDb )
        add( "CTLE " + Js( r.equalisation.ctleDb ) + " dB" );

    if( !r.equalisation.dfe.empty() )
        add( "DFE " + std::to_string( r.equalisation.dfe.size() ) + " taps" );

    return { r.driver + " to " + r.receiver
                     + ( r.differential ? " (pair with " + ( r.partner.empty() ? "its partner" : r.partner ) + ")"
                                        : "" )
                     + " at " + Js( r.rateGbps ) + " Gb/s (UI " + Js( r.uiPs ) + " ps): " + Js( r.lossDbNyquist )
                     + " dB loss at Nyquist" + ( r.routeMm ? ", " + Js( *r.routeMm ) + " mm routed" : "" ) + ".",
             "Eye " + Js( r.eye.heightMv ) + " mV by " + Js( r.eye.widthUi ) + " UI; at the target BER "
                     + Js( r.eye.heightAtBerMv ) + " mV by " + Js( r.eye.widthAtBerUi ) + " UI"
                     + ( !eqs.empty() ? " with " + eqs : " without equalisation" ) + ".",
             std::string( r.pass ? "Passes" : "Fails" ) + " the mask (" + Js( r.mask.heightMv ) + " mV by "
                     + Js( r.mask.widthUi ) + " UI: " + r.mask.source + ")." };
}

} // namespace ANALYSIS
