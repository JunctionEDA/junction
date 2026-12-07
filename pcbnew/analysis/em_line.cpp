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

#include "em_line.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <complex>
#include <map>
#include <memory>

#include "si_common.h"

using json = nlohmann::json;

namespace ANALYSIS
{

// ---------------------------------------------------------------- router/fieldsolve.ts

namespace
{

struct FIELD
{
    std::vector<double> V;
    int                 nx = 0, ny = 0;
    double              res = 0, half = 0, air = 0;
};

struct SOLVED
{
    double energy = 0;
    FIELD  f;
};

SOLVED solveField( const FEED_SECTION& s, double res, bool withDielectric )
{
    // a coarser solution first, as the starting guess
    std::unique_ptr<FIELD> coarse;

    if( res < 0.03 )
        coarse = std::make_unique<FIELD>( solveField( s, res * 2, withDielectric ).f );

    double depth = 0;

    for( int k = 0; k <= s.reference && k < (int) s.dielectrics.size(); k++ )
        depth += s.dielectrics[k].first;

    double deep = depth;
    double side = s.gap > 0 ? s.w / 2 + s.gap + std::max( 0.6, 1.2 * deep ) : s.w / 2 + std::max( 1.5, 5 * deep );
    double half = std::max( side, s.voidHalf + std::max( 0.5, deep ) );
    double air = std::max( 0.8, 2 * s.w );
    int    nx = (int) JsRound( ( 2 * half ) / res ) + 1, ny = (int) JsRound( ( air + depth + res ) / res ) + 1;
    std::vector<double>  V( (size_t) nx * ny, 0.0 ), eps( (size_t) nx * ny, 1.0 );
    std::vector<uint8_t> fixedc( (size_t) nx * ny, 0 );
    auto X = [&]( int i ) { return -half + i * res; };
    auto Y = [&]( int j ) { return -air + j * res; };

    if( coarse )
    {
        const FIELD& c = *coarse;

        for( int j = 0; j < ny; j++ )
        {
            for( int i = 0; i < nx; i++ )
            {
                double cx = ( X( i ) + c.half ) / c.res, cy = ( Y( j ) + c.air ) / c.res;
                int    i0 = std::max( 0, std::min( c.nx - 2, (int) std::floor( cx ) ) );
                int    j0 = std::max( 0, std::min( c.ny - 2, (int) std::floor( cy ) ) );
                double fx = std::min( 1.0, std::max( 0.0, cx - i0 ) ), fy = std::min( 1.0, std::max( 0.0, cy - j0 ) );
                int    n = c.nx;
                V[(size_t) j * nx + i] = ( c.V[j0 * n + i0] * ( 1 - fx ) + c.V[j0 * n + i0 + 1] * fx ) * ( 1 - fy )
                                         + ( c.V[( j0 + 1 ) * n + i0] * ( 1 - fx ) + c.V[( j0 + 1 ) * n + i0 + 1] * fx ) * fy;
            }
        }
    }

    std::vector<double> planes;
    double              acc = 0;

    for( int k = 0; k <= s.reference && k < (int) s.dielectrics.size(); k++ )
    {
        acc += s.dielectrics[k].first;
        planes.push_back( acc );
    }

    for( int j = 0; j < ny; j++ )
    {
        double y = Y( j );
        double er = 1;

        if( withDielectric && y >= 0 )
        {
            double a = 0;
            er = s.dielectrics.back().second;

            for( const auto& [th, e] : s.dielectrics )
            {
                if( y < a + th )
                {
                    er = e;
                    break;
                }

                a += th;
            }
        }

        for( int i = 0; i < nx; i++ )
        {
            double x = X( i );
            size_t id = (size_t) j * nx + i;
            eps[id] = er;

            if( i == 0 || j == 0 || i == nx - 1 || j == ny - 1 )
            {
                fixedc[id] = 1;
                V[id] = 0;
                continue;
            }

            if( y >= -s.t - 1e-9 && y <= 1e-9 )
            {
                if( std::abs( x ) <= s.w / 2 + 1e-9 )
                {
                    fixedc[id] = 1;
                    V[id] = 1;
                    continue;
                }

                if( s.gap > 0 && std::abs( x ) >= s.w / 2 + s.gap - 1e-9 )
                {
                    fixedc[id] = 1;
                    V[id] = 0;
                    continue;
                }
            }

            for( size_t k = 0; k < planes.size(); k++ )
            {
                if( std::abs( y - planes[k] ) < res / 2 && ( k == planes.size() - 1 || std::abs( x ) >= s.voidHalf ) )
                {
                    fixedc[id] = 1;
                    V[id] = 0;
                    break;
                }
            }

            if( !planes.empty() && y > planes.back() )
            {
                fixedc[id] = 1;
                V[id] = 0;
            }
        }
    }

    const double om = 1.94;

    for( int it = 0; it < 20000; it++ )
    {
        double delta = 0;

        for( int colour = 0; colour < 2; colour++ )
        {
            for( int j = 1; j < ny - 1; j++ )
            {
                for( int i = 1 + ( ( j + colour ) & 1 ); i < nx - 1; i += 2 )
                {
                    size_t id = (size_t) j * nx + i;

                    if( fixedc[id] )
                        continue;

                    double e0 = eps[id];
                    double ew = ( e0 + eps[id - 1] ) / 2, ee = ( e0 + eps[id + 1] ) / 2;
                    double en = ( e0 + eps[id - nx] ) / 2, es = ( e0 + eps[id + nx] ) / 2;
                    double nv = ( ew * V[id - 1] + ee * V[id + 1] + en * V[id - nx] + es * V[id + nx] ) / ( ew + ee + en + es );
                    double d = om * ( nv - V[id] );
                    V[id] += d;

                    if( std::abs( d ) > delta )
                        delta = std::abs( d );
                }
            }
        }

        if( delta < 2e-6 )
            break;
    }

    double energy = 0;

    for( int j = 0; j < ny - 1; j++ )
    {
        for( int i = 0; i < nx - 1; i++ )
        {
            size_t id = (size_t) j * nx + i;
            double gx = ( V[id + 1] - V[id] ) / res, gy = ( V[id + nx] - V[id] ) / res;
            energy += eps[id] * ( gx * gx + gy * gy ) * res * res;
        }
    }

    SOLVED out;
    out.energy = energy;
    out.f.V = std::move( V );
    out.f.nx = nx;
    out.f.ny = ny;
    out.f.res = res;
    out.f.half = half;
    out.f.air = air;
    return out;
}

const double C0 = 299792458, E0 = 8.8541878128e-12;

FEED_Z zAt( const FEED_SECTION& s, double res )
{
    double c = solveField( s, res, true ).energy, ca = solveField( s, res, false ).energy;
    return { 1 / ( C0 * std::sqrt( c * E0 * ca * E0 ) ), c / ca };
}

} // namespace


FEED_Z FeedImpedance( const FEED_SECTION& s, double res )
{
    FEED_Z a = zAt( s, res ), b = zAt( s, res / 2 );
    return { 2 * b.z - a.z, 2 * b.eeff - a.eeff };
}


// ---------------------------------------------------------------- sim/em-line.ts

namespace
{

typedef std::complex<double> CX;

struct M2
{
    CX A, B, C, D;
};

M2 mm( const M2& p, const M2& q )
{
    return { p.A * q.A + p.B * q.C, p.A * q.B + p.B * q.D, p.C * q.A + p.D * q.C, p.C * q.B + p.D * q.D };
}

// the operations as em-line.ts writes them out (its own complex division), so the last digits agree
CX cdiv( CX a, CX b )
{
    double d = b.real() * b.real() + b.imag() * b.imag();
    return { ( a.real() * b.real() + a.imag() * b.imag() ) / d, ( a.imag() * b.real() - a.real() * b.imag() ) / d };
}

CX ccosh( CX z ) { return { std::cosh( z.real() ) * std::cos( z.imag() ), std::sinh( z.real() ) * std::sin( z.imag() ) }; }
CX csinh( CX z ) { return { std::sinh( z.real() ) * std::cos( z.imag() ), std::cosh( z.real() ) * std::sin( z.imag() ) }; }

FEED_Z closedForm( double w, double h, double er )
{
    double u = w / std::max( h, 1e-3 );
    double ee = ( er + 1 ) / 2 + ( er - 1 ) / 2 / std::sqrt( 1 + 12 / u );
    double z = u <= 1 ? 60 / std::sqrt( ee ) * std::log( 8 / u + u / 4 )
                      : 120 * M_PI / ( std::sqrt( ee ) * ( u + 1.393 + 0.667 * std::log( u + 1.444 ) ) );
    return { z, ee };
}

double prec9( double v )
{
    char buf[48];
    std::snprintf( buf, sizeof buf, "%.9g", v );
    return std::stod( buf );
}

std::string sectionKey( const FEED_SECTION& s )
{
    std::string k = Js( s.w ) + "|" + Js( s.t ) + "|" + Js( s.gap ) + "|" + Js( s.voidHalf ) + "|" + std::to_string( s.reference );

    for( auto [th, er] : s.dielectrics )
        k += "|" + Js( th ) + "," + Js( er );

    return k;
}

json summarise( const std::vector<double>& f, const std::vector<double>& s11, const std::vector<double>* s21,
                const std::vector<double>& zre, const std::vector<double>& zim, double b0, double b1 )
{
    size_t n = f.size(), iMin = 0;

    for( size_t i = 1; i < n; i++ )
    {
        if( s11[i] < s11[iMin] )
            iMin = i;
    }

    double mid = ( b0 + b1 ) / 2;
    size_t iC = 0;

    for( size_t i = 1; i < n; i++ )
    {
        if( std::abs( f[i] - mid ) < std::abs( f[iC] - mid ) )
            iC = i;
    }

    std::vector<bool> inb( n );
    bool              any = false;

    for( size_t i = 0; i < n; i++ )
    {
        inb[i] = f[i] >= b0 && f[i] <= b1;
        any |= inb[i];
    }

    if( !any )
        inb[iC] = true;

    double g = std::pow( 10.0, s11[iC] / 20 );
    double worst = -INFINITY;

    for( size_t i = 0; i < n; i++ )
    {
        if( inb[i] )
            worst = std::max( worst, s11[i] );
    }

    json out = { { "best_db", JR2( s11[iMin] ) },
                 { "best_hz", f[iMin] },
                 { "band_hz", { b0, b1 } },
                 { "worst_in_band_db", JR2( worst ) },
                 { "centre_db", JR2( s11[iC] ) },
                 { "zin_centre", { JR2( zre[iC] ), JR2( zim[iC] ) } },
                 { "vswr_centre", g < 0.999 ? json( JR2( ( 1 + g ) / ( 1 - g ) ) ) : json( nullptr ) },
                 { "accepted_centre", JsRound( ( 1 - g * g ) * 1000 ) / 1000 } };

    if( s11[iMin] <= -10 )
    {
        size_t a = iMin, b = iMin;

        while( a > 0 && s11[a - 1] <= -10 )
            a--;

        while( b < n - 1 && s11[b + 1] <= -10 )
            b++;

        out["minus10_hz"] = { f[a], f[b] };
        out["minus10_bandwidth_hz"] = f[b] - f[a];
    }

    if( s21 )
    {
        double w21 = INFINITY;

        for( size_t i = 0; i < n; i++ )
        {
            if( inb[i] )
                w21 = std::min( w21, ( *s21 )[i] );
        }

        out["s21_centre_db"] = JR2( ( *s21 )[iC] );
        out["s21_worst_in_band_db"] = JR2( w21 );
    }

    return out;
}

} // namespace


json SolveFeed( const FEED_CIRCUIT& c, double fmin, double fmax, double b0, double b1, int points )
{
    struct LINE
    {
        double z, eeff, q, tand;
    };

    std::map<std::string, FEED_Z> cache;
    json                          sections = json::array();
    std::vector<std::optional<LINE>> lines;

    for( const FEED_ELEMENT& e : c.elements )
    {
        if( e.kind != FEED_ELEMENT::LINE )
        {
            lines.push_back( std::nullopt );
            continue;
        }

        FEED_Z zr;

        if( e.section )
        {
            std::string key = sectionKey( *e.section );
            auto        it = cache.find( key );
            zr = it != cache.end() ? it->second : FeedImpedance( *e.section, 0.02 );
            cache[key] = zr;
        }
        else
        {
            zr = closedForm( e.w, e.h ? e.h : 0.2, e.er );
        }

        double er = e.er;

        if( e.section )
        {
            double a = 0, t = 0;

            for( int k = 0; k <= e.section->reference && k < (int) e.section->dielectrics.size(); k++ )
            {
                a += e.section->dielectrics[k].first * e.section->dielectrics[k].second;
                t += e.section->dielectrics[k].first;
            }

            er = a / std::max( 1e-6, t );
        }

        // the share of the field in the dielectric sets how much of its loss the line sees
        double q = er > 1.001 ? std::max( 0.0, std::min( 1.0, ( er * ( zr.eeff - 1 ) ) / ( zr.eeff * ( er - 1 ) ) ) ) : 0;
        json   sec = { { "layer", e.layer },
                       { "len_mm", JR3( e.len ) },
                       { "w_mm", e.w },
                       { "z0", JsRound( zr.z * 10 ) / 10 },
                       { "eeff", JR2( zr.eeff ) } };

        if( e.section && e.section->gap )
            sec["gap_mm"] = e.section->gap;

        sections.push_back( sec );
        lines.push_back( LINE{ zr.z, zr.eeff, q, e.tand } );
    }

    double              z0 = c.z0;
    std::vector<double> f, s11, s21, zre, zim;
    json                sp11 = json::array(), sp21 = json::array(), sp12 = json::array(), sp22 = json::array();

    for( int i = 0; i < points; i++ )
    {
        double fi = fmin + ( fmax - fmin ) * i / ( points - 1 );
        double w = 2 * M_PI * fi;
        M2     T{ 1, 0, 0, 1 };

        for( size_t k = 0; k < c.elements.size(); k++ )
        {
            const FEED_ELEMENT& e = c.elements[k];
            M2                  E;

            if( e.kind == FEED_ELEMENT::LINE )
            {
                const LINE& L = *lines[k];
                double      beta = w * std::sqrt( L.eeff ) / C0;
                double      alpha = ( beta / 2 ) * L.q * L.tand;
                CX          gl( alpha * e.len / 1000, beta * e.len / 1000 );
                CX          Z( L.z, 0 );
                E = { ccosh( gl ), Z * csinh( gl ), cdiv( csinh( gl ), Z ), ccosh( gl ) };
            }
            else if( e.kind == FEED_ELEMENT::VIA )
            {
                E = { 1, CX( 0, w * e.viaL ), 0, 1 };
            }
            else
            {
                std::optional<CX> Z;

                if( e.isShort )
                    Z = CX( 0, 0 );
                else if( e.open )
                    Z = std::nullopt;
                else if( e.C && *e.C )
                    Z = CX( 0, -1 / ( w * *e.C ) );
                else if( e.L && *e.L )
                    Z = CX( 0, w * *e.L );
                else
                    Z = CX( e.R.value_or( 0 ), 0 );

                if( e.kind == FEED_ELEMENT::SERIES )
                    E = Z ? M2{ 1, *Z, 0, 1 } : M2{ 1, 1e12, 0, 1 };
                else
                    E = Z ? M2{ 1, 0, cdiv( 1, ( Z->real() == 0 && Z->imag() == 0 ) ? CX( 1e-9, 0 ) : *Z ), 1 } : M2{ 1, 0, 0, 1 };
            }

            T = mm( T, E );
        }

        CX zl( z0, 0 );
        CX den = ( T.A + cdiv( T.B, zl ) ) + ( T.C * zl + T.D );
        CX g = cdiv( ( T.A + cdiv( T.B, zl ) ) + CX( -( T.C * zl ).real() - T.D.real(), -( T.C * zl ).imag() - T.D.imag() ), den );
        CX t = cdiv( 2, den );
        CX zin = cdiv( T.A * zl + T.B, T.C * zl + T.D );
        CX det = T.A * T.D + CX( -1, 0 ) * ( T.B * T.C );
        CX s12 = cdiv( CX( 2, 0 ) * det, den );
        CX s22 = cdiv( ( -T.A + cdiv( T.B, zl ) ) + ( -( T.C * zl ) + T.D ), den );
        auto q = []( CX v ) { return json::array( { prec9( v.real() ), prec9( v.imag() ) } ); };
        sp11.push_back( q( g ) );
        sp21.push_back( q( t ) );
        sp12.push_back( q( s12 ) );
        sp22.push_back( q( s22 ) );
        f.push_back( fi );
        s11.push_back( JsRound( 20 * std::log10( std::max( std::abs( g ), 1e-12 ) ) * 1000 ) / 1000 );
        s21.push_back( JsRound( 20 * std::log10( std::max( std::abs( t ), 1e-12 ) ) * 1000 ) / 1000 );
        zre.push_back( JsRound( zin.real() * 1000 ) / 1000 );
        zim.push_back( JsRound( zin.imag() * 1000 ) / 1000 );
    }

    json result = { { "f", f },
                    { "s11_db", s11 },
                    { "s21_db", s21 },
                    { "zin_re", zre },
                    { "zin_im", zim },
                    { "summary", summarise( f, s11, &s21, zre, zim, b0, b1 ) },
                    { "info", { { "mode", "line" }, { "engine", "line" } } },
                    { "sparams", { { "z0", z0 }, { "ports", 2 }, { "s11", sp11 }, { "s21", sp21 }, { "s12", sp12 }, { "s22", sp22 } } } };
    return { { "result", result }, { "sections", sections } };
}


// ---------------------------------------------------------------- sim/em-result.ts

namespace
{

std::string ghz( double hz )
{
    char buf[32];
    std::snprintf( buf, sizeof buf, "%.3f GHz", hz / 1e9 );
    return buf;
}

const double E24[] = { 1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0,
                       3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1, 10 };

std::string partValue( double v, char unit )
{
    if( !( v > 0 ) || !std::isfinite( v ) )
        return "-";

    double exp = std::floor( std::log10( v ) );
    double m = v / std::pow( 10.0, exp );
    double best = E24[0], d = INFINITY;

    for( double e : E24 )
    {
        if( std::abs( std::log( e / m ) ) < d )
        {
            d = std::abs( std::log( e / m ) );
            best = e;
        }
    }

    double val = best * std::pow( 10.0, exp );
    static const std::pair<double, const char*> pre[] = { { 1e-15, "f" }, { 1e-12, "p" }, { 1e-9, "n" },
                                                          { 1e-6, "u" },  { 1e-3, "m" },  { 1, "" } };
    double      s = pre[0].first;
    const char* p = pre[0].second;

    for( const auto& q : pre )
    {
        if( val >= q.first * 0.999 )
        {
            s = q.first;
            p = q.second;
        }
    }

    double n = val / s;
    return Js( n >= 10 ? JsRound( n ) : JsRound( n * 10 ) / 10 ) + " " + p + std::string( 1, unit );
}

struct REACT
{
    char        kind;
    std::string text;
};

REACT reactance( double x, double f )
{
    double w = 2 * M_PI * f;

    if( x > 0 )
        return { 'L', partValue( x / w, 'H' ) };

    return { 'C', partValue( -1 / ( w * x ), 'F' ) };
}

double num( const json& j, const char* k, double d = 0 )
{
    return j.contains( k ) && j[k].is_number() ? j[k].get<double>() : d;
}

} // namespace


json LMatch( double r, double x, double z0, double f )
{
    json out = json::array();

    if( !( r > 0 ) )
        return out;

    double g = r / ( r * r + x * x ), b = -x / ( r * r + x * x );

    if( g <= 1 / z0 )
    {
        for( int sgn : { 1, -1 } )
        {
            double bShunt = -b + sgn * std::sqrt( g / z0 - g * g );
            double yre = g, yim = b + bShunt;
            double zr = yre / ( yre * yre + yim * yim ), zi = -yim / ( yre * yre + yim * yim );
            double xs = -zi;

            if( std::abs( zr - z0 ) > 0.5 )
                continue;

            std::string se = std::abs( xs ) < 1e-6 ? "series 0 ohm" : ( [&] { REACT q = reactance( xs, f ); return "series " + std::string( 1, q.kind ) + " " + q.text; } )();
            std::string sh = bShunt == 0 ? "no shunt" : ( [&] { REACT q = reactance( -1 / bShunt, f ); return "shunt " + std::string( 1, q.kind ) + " " + q.text; } )();
            out.push_back( { { "topology", "series part, then shunt part to ground at the antenna" }, { "parts", { se, sh } } } );
        }
    }

    if( r <= z0 )
    {
        for( int sgn : { 1, -1 } )
        {
            double xt = sgn * std::sqrt( r * ( z0 - r ) );
            double xSeries = xt - x;
            double yim = -xt / ( r * r + xt * xt );
            double bShunt = -yim;
            std::string sh = std::abs( bShunt ) < 1e-12 ? "no shunt" : ( [&] { REACT q = reactance( -1 / bShunt, f ); return "shunt " + std::string( 1, q.kind ) + " " + q.text; } )();
            std::string se = std::abs( xSeries ) < 1e-6 ? "series 0 ohm" : ( [&] { REACT q = reactance( xSeries, f ); return "series " + std::string( 1, q.kind ) + " " + q.text; } )();
            out.push_back( { { "topology", "shunt part to ground at the chip side, then series part to the antenna" }, { "parts", { sh, se } } } );
        }
    }

    while( out.size() > 2 )
        out.erase( out.size() - 1 );

    return out;
}


json EmVerdict( const json& res, const std::string& mode, double z0 )
{
    const json&              s = res["summary"];
    std::vector<std::string> v;
    double                   b0 = s["band_hz"][0].get<double>(), b1 = s["band_hz"][1].get<double>();
    double                   fc = ( b0 + b1 ) / 2;
    double                   worst = num( s, "worst_in_band_db" ), best = num( s, "best_db" ), bestHz = num( s, "best_hz" );
    bool                     ok = worst <= -10;
    auto                     pct = []( double v ) { char b[32]; std::snprintf( b, sizeof b, "%.1f", v ); return std::string( b ); };

    if( mode == "antenna" )
    {
        if( ok )
        {
            v.push_back( "Matched across the band: S11 is " + Js( worst ) + " dB or better from " + ghz( b0 ) + " to "
                         + ghz( b1 ) + " (best " + Js( best ) + " dB at " + ghz( bestHz ) + ")." );
        }
        else if( best <= -10 && ( bestHz < b0 || bestHz > b1 ) )
        {
            double shift = ( bestHz - fc ) / fc;
            v.push_back( "Detuned: it resonates at " + ghz( bestHz ) + " (" + Js( best ) + " dB), "
                         + pct( std::abs( shift * 100 ) ) + " % " + ( shift < 0 ? "below" : "above" )
                         + " the band, and only reaches " + Js( worst ) + " dB inside it." );
            v.push_back( shift < 0 ? "Make the radiating arm about " + pct( std::abs( shift * 100 ) )
                                             + " % shorter (a resonance moves about as the inverse of the length), or "
                                               "retune the matching network."
                                   : "Make the radiating arm about " + pct( std::abs( shift * 100 ) )
                                             + " % longer, or retune the matching network." );
        }
        else
        {
            v.push_back( "Not matched: S11 in the band is only " + Js( worst ) + " dB (best " + Js( best ) + " dB at "
                         + ghz( bestHz ) + "); " + Js( JsRound( ( 1 - num( s, "accepted_centre" ) ) * 100 ) )
                         + " % of the power comes back at the band's centre." );
        }

        if( s.contains( "minus10_bandwidth_hz" ) && num( s, "minus10_bandwidth_hz" ) )
        {
            v.push_back( "The -10 dB band runs from " + ghz( s["minus10_hz"][0].get<double>() ) + " to "
                         + ghz( s["minus10_hz"][1].get<double>() ) + " ("
                         + Js( JsRound( num( s, "minus10_bandwidth_hz" ) / 1e6 ) ) + " MHz)." );
        }

        if( s.contains( "farfield" ) && s["farfield"].is_object() )
        {
            const json&              ff = s["farfield"];
            std::vector<std::string> bits;
            auto has = [&]( const char* k ) { return ff.contains( k ) && ff[k].is_number(); };

            if( has( "gain_dbi" ) )
                bits.push_back( "peak gain " + Js( ff["gain_dbi"].get<double>() ) + " dBi" );
            if( has( "directivity_dbi" ) )
                bits.push_back( "directivity " + Js( ff["directivity_dbi"].get<double>() ) + " dBi" );
            if( has( "radiation_efficiency" ) )
                bits.push_back( "radiation efficiency " + Js( JsRound( ff["radiation_efficiency"].get<double>() * 100 ) ) + " %" );
            if( has( "total_efficiency" ) )
                bits.push_back( "total efficiency " + Js( JsRound( ff["total_efficiency"].get<double>() * 100 ) ) + " % (with the mismatch)" );

            if( !bits.empty() )
            {
                std::string j;

                for( size_t i = 0; i < bits.size(); i++ )
                    j += ( i ? ", " : "" ) + bits[i];

                v.push_back( "At " + ghz( num( ff, "at_hz" ) ) + ": " + j + "." );
            }
        }

        if( s.contains( "farfield_note" ) && s["farfield_note"].is_string() && !s["farfield_note"].get<std::string>().empty() )
            v.push_back( s["farfield_note"].get<std::string>() );
    }
    else
    {
        v.push_back( ok ? "The feed is matched: S11 is " + Js( worst ) + " dB or better across " + ghz( b0 ) + " to "
                                  + ghz( b1 ) + " (a " + Js( z0 ) + " ohm line and its ports)."
                        : "The feed reflects: S11 reaches " + Js( worst ) + " dB in the band (-10 dB is the usual "
                          "limit, -15 dB for a good feed), so the line or a part on it is not " + Js( z0 ) + " ohm." );

        if( s.contains( "s21_worst_in_band_db" ) && s["s21_worst_in_band_db"].is_number() )
        {
            char b[32];
            std::snprintf( b, sizeof b, "%.2f", std::abs( s["s21_worst_in_band_db"].get<double>() ) );
            v.push_back( "Insertion loss in the band: " + std::string( b ) + " dB at worst." );
        }
    }

    double zr = s["zin_centre"][0].get<double>(), zi = s["zin_centre"][1].get<double>();
    std::string line = "Input impedance at " + ghz( fc ) + ": " + Js( zr ) + " " + ( zi < 0 ? "-" : "+" ) + " j"
                       + Js( std::abs( zi ) ) + " ohm";

    if( s.contains( "vswr_centre" ) && s["vswr_centre"].is_number() && s["vswr_centre"].get<double>() )
        line += " (VSWR " + Js( s["vswr_centre"].get<double>() ) + ")";

    v.push_back( line + "." );
    json out = { { "ok", ok }, { "verdict", v } };

    if( !ok && mode == "antenna" )
    {
        json nets = LMatch( zr, zi, z0, fc );

        if( !nets.empty() )
            out["match"] = { { "at_hz", fc }, { "zin", { zr, zi } }, { "networks", nets } };
    }

    return out;
}


json EmLineAnswer( const EM_PLAN& plan )
{
    const json& m = plan.model;
    auto        t0 = std::chrono::steady_clock::now();
    json        solved = SolveFeed( *plan.circuit, m["fmin"].get<double>(), m["fmax"].get<double>(),
                                    m["band"][0].get<double>(), m["band"][1].get<double>(), 401 );
    json        res = solved["result"];
    double      secs = std::chrono::duration<double>( std::chrono::steady_clock::now() - t0 ).count();
    res["info"] = { { "mode", "line" }, { "engine", "line" }, { "title", m["title"] }, { "seconds", JsRound( secs * 10 ) / 10 } };
    json v = EmVerdict( res, "line", m["z0"].get<double>() );

    std::vector<std::string> notes = plan.notes;
    notes.insert( notes.end(), plan.circuit->notes.begin(), plan.circuit->notes.end() );
    json parts = json::array();

    for( const FEED_ELEMENT& e : plan.circuit->elements )
    {
        if( e.kind == FEED_ELEMENT::LINE )
            continue;

        if( e.kind == FEED_ELEMENT::VIA )
            parts.push_back( "via " + e.at );
        else
            parts.push_back( std::string( e.kind == FEED_ELEMENT::SERIES ? "series " : "shunt " ) + e.ref
                             + ( e.isShort ? " (link)" : e.open ? " (open)" : "" ) );
    }

    // a few S11 points over the sweep, for a reader without the picture (em-run.ts table)
    json   sweep = json::array();
    size_t n = res["f"].size(), step = std::max<size_t>( 1, n / 12 );

    for( size_t i = 0; i < n; i += step )
    {
        double re = res["zin_re"][i].get<double>(), im = res["zin_im"][i].get<double>();
        sweep.push_back( { { "ghz", JsRound( res["f"][i].get<double>() / 1e6 ) / 1000 },
                           { "s11_db", res["s11_db"][i] },
                           { "s21_db", res["s21_db"][i] },
                           { "zin", Js( JsRound( re * 10 ) / 10 ) + ( im < 0 ? "-" : "+" ) + "j" + Js( std::abs( JsRound( im * 10 ) / 10 ) ) } } );
    }

    json out = { { "state", "done" },
                 { "ok", v["ok"] },
                 { "verdict", v["verdict"] },
                 { "summary", res["summary"] },
                 { "simulated", plan.what },
                 { "engine", "transmission line" },
                 { "sections", solved["sections"] },
                 { "parts", parts },
                 { "sweep", sweep },
                 { "solver", "Each track's cross-section by the 2D field solver (its gap to the pour, the planes under "
                             "it, the stackup), cascaded as lossy transmission lines with the vias and parts; engine "
                             "\"openems\" runs the full 3D solve." },
                 { "res", res } };

    if( v.contains( "match" ) )
        out["matching_network"] = v["match"];

    if( !notes.empty() )
        out["notes"] = notes;

    return out;
}


namespace
{

/// JavaScript's toExponential(9): "1.234567890e-3".
std::string jsExp9( double v )
{
    char buf[48];
    std::snprintf( buf, sizeof buf, "%.9e", v );
    std::string s = buf;
    size_t      e = s.find( 'e' );
    std::string mant = s.substr( 0, e ), ex = s.substr( e + 1 );
    char        sign = ex[0];
    ex = ex.substr( 1 );
    ex.erase( 0, std::min( ex.find_first_not_of( '0' ), ex.size() - 1 ) );
    return mant + "e" + ( sign == '-' ? "-" : "+" ) + ex;
}

/// JavaScript's toPrecision(10) for an ordinary number.
std::string jsPrec10( double v )
{
    if( v == 0 )
        return "0.000000000";

    int e = (int) std::floor( std::log10( std::abs( v ) ) );

    if( e < -6 || e >= 10 )
        return jsExp9( v );

    char buf[64];
    std::snprintf( buf, sizeof buf, "%.*f", std::max( 0, 9 - e ), v );
    return buf;
}

} // namespace


std::pair<std::string, std::string> EmTouchstone( const json& res, const std::string& title )
{
    if( !res.contains( "sparams" ) || !res["sparams"].is_object() || !res["sparams"].contains( "s11" )
        || res["sparams"]["s11"].empty() )
        return {};

    const json& sp = res["sparams"];
    bool two = sp.value( "ports", 1 ) == 2 && sp.contains( "s21" ) && sp.contains( "s12" ) && sp.contains( "s22" );
    std::string base;

    for( char ch : title )
        base += ( std::isalnum( (unsigned char) ch ) || ch == '_' || ch == '.' || ch == '-' ) ? ch : '_';

    // runs of replaced characters are one "_", none at the ends
    std::string squeezed;

    for( char ch : base )
    {
        if( ch == '_' && !squeezed.empty() && squeezed.back() == '_' )
            continue;

        squeezed += ch;
    }

    while( !squeezed.empty() && squeezed.front() == '_' )
        squeezed.erase( 0, 1 );

    while( !squeezed.empty() && squeezed.back() == '_' )
        squeezed.pop_back();

    if( squeezed.empty() )
        squeezed = "board";

    std::string engine = res.contains( "info" ) && res["info"].contains( "engine" ) ? res["info"]["engine"].get<std::string>() : "openems";
    std::string text = "! " + title + "\n! Junction simulate_em, engine " + engine + ", reference " + Js( sp["z0"].get<double>() )
                       + " ohm\n! " + ( two ? "S11 S21 S12 S22" : "S11" ) + "\n# GHZ S RI R " + Js( sp["z0"].get<double>() ) + "\n";
    auto g = []( double v ) { return std::abs( v ) < 1e-15 ? std::string( "0" ) : jsExp9( v ); };

    for( size_t k = 0; k < res["f"].size(); k++ )
    {
        std::string row = jsPrec10( res["f"][k].get<double>() / 1e9 );
        std::vector<const char*> keys = two ? std::vector<const char*>{ "s11", "s21", "s12", "s22" } : std::vector<const char*>{ "s11" };

        for( const char* key : keys )
            row += " " + g( sp[key][k][0].get<double>() ) + " " + g( sp[key][k][1].get<double>() );

        text += row + "\n";
    }

    return { squeezed + ".s" + ( two ? "2" : "1" ) + "p", text };
}

} // namespace ANALYSIS
