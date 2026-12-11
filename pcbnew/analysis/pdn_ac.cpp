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

#include "pdn_ac.h"

#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdio>
#include <map>
#include <set>

#include "si_common.h"
#include "si_topology.h"

namespace ANALYSIS
{

namespace
{
const double MU0 = 4e-7 * M_PI, EPS0 = 8.854e-12;

struct CX
{
    double re = 0, im = 0;
};

CX cadd( CX a, CX b )
{
    return { a.re + b.re, a.im + b.im };
}

CX cinv( CX a )
{
    double d = a.re * a.re + a.im * a.im;

    if( d == 0 )
        d = 1e-300;

    return { a.re / d, -a.im / d };
}

double cabs( CX a )
{
    return std::hypot( a.re, a.im );
}

/// Number(v.toPrecision(4))
double prec4( double v )
{
    if( v == 0 || !std::isfinite( v ) )
        return v;

    char buf[48];
    std::snprintf( buf, sizeof buf, "%.3e", v );
    return std::strtod( buf, nullptr );
}

struct PKG
{
    std::string name;
    double      esl;
};

PKG packageOf( const std::string& lib )
{
    static const std::vector<std::tuple<const char*, const char*, double>> PKG_ESL = {
        { R"(0201|0603Metric)", "0201", 0.3 }, { R"(0402|1005Metric)", "0402", 0.45 },
        { R"(0603|1608Metric)", "0603", 0.6 }, { R"(0805|2012Metric)", "0805", 0.75 },
        { R"(1206|3216Metric)", "1206", 0.9 }, { R"(1210|3225Metric)", "1210", 1.0 },
    };

    for( const auto& [re, name, esl] : PKG_ESL )
    {
        if( Rx( lib, re ) )
            return { name, esl };
    }

    bool elec = Rx( lib, R"(CP_|Elec|Tantal)" );
    return { elec ? "electrolytic" : "unknown", elec ? 3.0 : 0.8 };
}

/// An X5R / X7R MLCC's usual ESR at its self-resonance for its capacitance.
double mlccEsr( double c )
{
    return std::min( 0.5, std::max( 0.003, 0.012 * std::pow( c / 1e-6, -0.45 ) ) );
}

std::optional<double> fieldNum( const PHYS_FP& f, const std::string& name, double unit )
{
    for( const auto& [k, v] : f.fields )
    {
        if( Upper( k ) != Upper( name ) )
            continue;

        std::vector<std::string> m = RxMatch( v, R"(^\s*(\d+(?:[.,]\d+)?)\s*(m|n|p|u)?)" );

        if( m.empty() )
            continue;

        std::string n = m[1];
        std::replace( n.begin(), n.end(), ',', '.' );
        double x = std::atof( n.c_str() );

        if( m.size() > 2 && !m[2].empty() )
        {
            char s = (char) std::tolower( (unsigned char) m[2][0] );
            return x * ( s == 'm' ? 1e-3 : s == 'n' ? 1e-9 : s == 'p' ? 1e-12 : 1e-6 );
        }

        return x * unit;
    }

    return std::nullopt;
}

/// Inductance of a via barrel h long, d across (Johnson's formula), nH.
double viaNh( double h, double d )
{
    return h > 0 && d > 0 ? 0.2 * h * ( std::log( 4 * h / d ) + 1 ) : 0;
}

/// Spreading inductance between two ports s apart in a plane pair h apart, H.
double spreadH( double h, double s, double ra, double rb )
{
    return MU0 * h / ( 2 * M_PI ) * std::log( std::max( 1.0001, s * s / ( ra * rb ) ) );
}

double ringArea( const RING& pts )
{
    double a = 0;

    for( size_t i = 0; i < pts.size(); i++ )
    {
        const PT& p = pts[i];
        const PT& q = pts[( i + 1 ) % pts.size()];
        a += p.x * q.y - q.x * p.y;
    }

    return std::fabs( a ) / 2;
}

/// A fill's area, its holes taken out (even-odd: a ring inside an odd number of others is a hole).
double fillArea( const RINGS& rings )
{
    double a = 0;

    for( size_t i = 0; i < rings.size(); i++ )
    {
        int depth = 0;

        for( size_t j = 0; j < rings.size(); j++ )
        {
            if( j != i && !rings[i].empty() && InsideRing( rings[j], rings[i][0].x, rings[i][0].y ) )
                depth++;
        }

        a += ( depth % 2 ? -1 : 1 ) * ringArea( rings[i] );
    }

    return a;
}

std::string firstCu( const PHYSICS& m, const PHYS_PAD& p )
{
    for( size_t i = 0; i < p.on.size() && i < m.copper.size(); i++ )
    {
        if( p.on[i] )
            return m.copper[i].name;
    }

    return "F.Cu";
}

struct BR
{
    double r, l, c;
};

struct CAND
{
    std::string v;
    double      c;
    std::string pkg;
    double      esl;
};

const std::vector<CAND>& cands()
{
    static const std::vector<CAND> c = {
        { "22u", 22e-6, "0805", 0.75 },   { "10u", 10e-6, "0603", 0.6 },    { "4.7u", 4.7e-6, "0603", 0.6 },
        { "1u", 1e-6, "0402", 0.45 },     { "220n", 220e-9, "0402", 0.45 }, { "100n", 100e-9, "0402", 0.45 },
        { "22n", 22e-9, "0402", 0.45 },   { "10n", 10e-9, "0201", 0.3 },    { "1n", 1e-9, "0201", 0.3 },
    };
    return c;
}
} // namespace


std::optional<double> ParseCap( const std::string& aValue )
{
    // String(v).replace(/\s+/g, " "), with the micro signs read as u
    std::string v;
    bool        space = false;

    for( size_t i = 0; i < aValue.size(); i++ )
    {
        unsigned char c = (unsigned char) aValue[i];

        if( std::isspace( c ) )
        {
            if( !space )
                v += ' ';

            space = true;
            continue;
        }

        space = false;

        if( ( c == 0xC2 && i + 1 < aValue.size() && (unsigned char) aValue[i + 1] == 0xB5 )
            || ( c == 0xCE && i + 1 < aValue.size() && (unsigned char) aValue[i + 1] == 0xBC ) )
        {
            v += '\x01';   // a micro sign: a non-word character to \b, as in JavaScript
            i++;
            continue;
        }

        v += (char) c;
    }

    std::vector<std::string> m = RxMatch( v, "^\\s*(\\d+(?:[.,]\\d+)?)\\s*([pnum\\x01]?)\\s*(?:F|f)?(\\d*)\\b", false );

    if( m.empty() )
    {
        // Number(v)
        std::string t = v;
        t.erase( 0, t.find_first_not_of( ' ' ) );
        t.erase( t.find_last_not_of( ' ' ) + 1 );

        if( t.empty() )
            return std::nullopt;

        char*  end = nullptr;
        double n = std::strtod( t.c_str(), &end );

        if( *end || !std::isfinite( n ) )
            return std::nullopt;

        return n > 0 && n < 1 ? std::optional<double>( n ) : std::nullopt;
    }

    auto scale = []( const std::string& k ) -> double
    {
        if( k.empty() )
            return 1;

        switch( k[0] )
        {
        case 'p': return 1e-12;
        case 'n': return 1e-9;
        case 'u':
        case '\x01': return 1e-6;
        case 'm': return 1e-3;
        default: return 1;
        }
    };

    std::string n = m[1];
    std::replace( n.begin(), n.end(), ',', '.' );
    std::string k = m.size() > 2 ? m[2] : std::string();
    std::string d = m.size() > 3 ? m[3] : std::string();
    double      x = std::atof( n.c_str() ) * scale( k );

    if( !d.empty() && !k.empty() )
        x += std::atof( ( "0." + d ).c_str() ) * scale( k );   // 4u7

    if( k.empty() && x >= 1 )
        return std::nullopt;   // a bare 10 is not ten farads

    return x > 0 ? std::optional<double>( x ) : std::nullopt;
}


std::string PdnHz( double hz )
{
    return hz >= 1e6 ? Js( JR2( hz / 1e6 ) ) + " MHz" : Js( JR2( hz / 1e3 ) ) + " kHz";
}


PDN_RESULT PdnAc( const PHYSICS& m, const PDN_OPTIONS& o )
{
    const std::string net = o.net;

    if( net.empty() )
        throw ANALYSIS_ERROR( "Name the supply net (3V3, +1V8 …)." );

    struct PADREF
    {
        const PHYS_PAD* p;
        const PHYS_FP*  fp;
    };

    std::vector<PADREF> onNet;

    for( const PHYS_FP& f : m.footprints )
    {
        for( int pi : f.pads )
        {
            if( Bare( m.pads[pi].net ) == Bare( net ) )
                onNet.push_back( { &m.pads[pi], &f } );
        }
    }

    if( onNet.empty() )
        throw ANALYSIS_ERROR( "No pad is on " + Bare( net ) + "." );

    double vName = VoltsOf( net );
    double volts = o.volts ? *o.volts : vName >= 0 ? vName : std::nan( "" );
    std::vector<std::string> notes;

    if( !( volts > 0 ) && !( o.targetOhm && *o.targetOhm > 0 ) )
        throw ANALYSIS_ERROR( "The voltage of " + Bare( net ) + " is not in its name: give volts or target_ohm." );

    double ripple = ( o.ripplePct ? *o.ripplePct : 5 ) / 100, it = o.transientA ? *o.transientA : 1;
    double target = o.targetOhm && *o.targetOhm > 0 ? *o.targetOhm : volts * ripple / it;
    double fMin = o.fMin ? *o.fMin : 1e4, fMax = o.fMax ? *o.fMax : 1e8;

    // the stack, the net's plane and the ground plane that faces it
    // the stackup as the web reads it (integrity-base.ts boardStack: the board's own, or the web's usual build)
    const TSTACK s = BoardStack( StackupOf( m ) );
    double       total = 0;

    for( const TSTACK::CU& c : s.cu )
        total += c.t;

    for( const TSTACK::DIEL& d : s.diel )
        total += d.t;
    std::vector<std::pair<std::string, double>> area, gArea;   // insertion-ordered maps

    auto addTo = []( std::vector<std::pair<std::string, double>>& mp, const std::string& k, double a )
    {
        for( auto& e : mp )
        {
            if( e.first == k )
            {
                e.second += a;
                return;
            }
        }

        mp.push_back( { k, a } );
    };

    for( const PHYS_FILL& f : m.fills )
    {
        if( f.net.empty() )
            continue;

        double             a = fillArea( f.rings );
        const std::string& layer = m.copper[f.li].name;

        if( Bare( f.net ) == Bare( net ) )
            addTo( area, layer, a );
        else if( IsGround( f.net ) )
            addTo( gArea, layer, a );
    }

    std::optional<PDN_PLANE> plane;
    std::vector<std::pair<std::string, double>> byArea = area;
    std::stable_sort( byArea.begin(), byArea.end(), []( const auto& p, const auto& q ) { return q.second - p.second < 0; } );

    for( const auto& [layer, a] : byArea )
    {
        if( !s.Cu( layer ) || a < 25 )
            continue;

        bool        found = false;
        std::string bg;
        double      bh = 0, ber = 0;

        for( const auto& [g, ga] : gArea )
        {
            if( g == layer || ga < 25 )
                continue;

            double h, er;
            s.Between( layer, g, h, er );

            if( h > 0 && ( !found || h < bh ) )
            {
                found = true;
                bg = g;
                bh = h;
                ber = er;
            }
        }

        if( found )
        {
            double ga = 0;

            for( const auto& e : gArea )
            {
                if( e.first == bg )
                    ga = e.second;
            }

            double    ov = std::min( a, ga );
            PDN_PLANE p;
            p.layer = layer;
            p.ground = bg;
            p.hMm = JR3( bh );
            p.er = JR2( ber );
            p.areaMm2 = JsRound( ov );
            p.cNf = JR3( EPS0 * ber * ov * 1e-6 / ( bh * 1e-3 ) * 1e9 );
            plane = p;
            break;
        }
    }

    if( !plane )
        notes.push_back( Bare( net )
                         + " has no pour facing a ground pour, so the capacitors reach the load through traces (0.6 nH/mm) "
                           "and there is no plane capacitance. A plane pair lowers the impedance above about 50 MHz." );

    // the load
    static const char* PASSIVE = R"(^(R|C|L|FB|D|LED|TP|JP|SW|Y|X)\d)";
    static const char* REG = R"(reg|ldo|buck|boost|dc-?dc|tps|lm\d|ams1117|ap2112|xc62|mp\d|rt\d|sy8|tlv7|mic5|ncp|ld1117)";
    std::vector<PADREF> loadPads;

    if( !o.load.empty() )
    {
        for( const PADREF& p : onNet )
        {
            if( p.fp->ref == o.load )
                loadPads.push_back( p );
        }

        if( loadPads.empty() )
            throw ANALYSIS_ERROR( o.load + " has no pad on " + Bare( net ) + "." );
    }
    else
    {
        for( const PADREF& p : onNet )
        {
            if( Rx( p.fp->ref, R"(^(U|IC|MOD|A)\d)" ) && !Rx( p.fp->lib + " " + p.fp->value, REG ) )
                loadPads.push_back( p );
        }

        if( loadPads.empty() )
        {
            for( const PADREF& p : onNet )
            {
                if( !Rx( p.fp->ref, PASSIVE ) && !Rx( p.fp->ref, R"(^(J|P|CN|USB|BT)\d)" ) )
                    loadPads.push_back( p );
            }
        }
    }

    if( loadPads.empty() )
        throw ANALYSIS_ERROR( "Nothing on " + Bare( net )
                              + " looks like its load (a chip). Name it with load, for example \"U1\"." );

    double lx = 0, ly = 0;

    for( const PADREF& p : loadPads )
        lx += p.p->x;

    for( const PADREF& p : loadPads )
        ly += p.p->y;

    lx /= loadPads.size();
    ly /= loadPads.size();

    std::vector<std::string> loadRefs;

    for( const PADREF& p : loadPads )
    {
        if( std::find( loadRefs.begin(), loadRefs.end(), p.fp->ref ) == loadRefs.end() )
            loadRefs.push_back( p.fp->ref );
    }

    // mounting: a pad's run to the nearest via of its net, and the via down to the plane
    struct MOUNT
    {
        double run, viaNh;
        int    n;
        double r;
    };

    auto viaFor = [&]( const PHYS_PAD& p ) -> MOUNT
    {
        const std::string& n = p.net;
        std::string        layer = firstCu( m, p );

        if( plane && ( ( layer == plane->layer && Bare( n ) == Bare( net ) ) || ( IsGround( n ) && layer == plane->ground ) ) )
            return { 0, 0, 1, 0.2 };

        struct NEAR_PT
        {
            const PHYS_VIA* v;
            double          d;
        };

        std::vector<NEAR_PT> near_;

        for( const PHYS_VIA& v : m.vias )
        {
            if( Bare( v.net ) != Bare( n ) )
                continue;

            double d = std::hypot( v.x - p.x, v.y - p.y );

            if( d < 6 )
                near_.push_back( { &v, d } );
        }

        std::stable_sort( near_.begin(), near_.end(), []( const NEAR_PT& a, const NEAR_PT& b ) { return a.d - b.d < 0; } );

        std::string tgt = IsGround( n ) ? ( plane ? plane->ground : "" ) : ( plane ? plane->layer : "" );
        double      depth;
        {
            const TSTACK::CU* a = s.Cu( layer );
            const TSTACK::CU* b = !tgt.empty() ? s.Cu( tgt ) : nullptr;
            depth = a && b ? std::fabs( b->z - a->z ) : ( total ? total : 1.6 );
        }

        if( near_.empty() )
            return { plane ? 3.0 : 0.0, viaNh( depth, 0.3 ), 1, 0.15 };

        std::vector<NEAR_PT> close;

        for( const NEAR_PT& q : near_ )
        {
            if( q.d <= near_[0].d + 0.6 && close.size() < 4 )
                close.push_back( q );
        }

        double drill = close[0].v->drill ? close[0].v->drill : 0.3;
        return { std::max( 0.0, near_[0].d - std::min( p.w, p.h ) / 2 ), viaNh( depth, drill ) / close.size(),
                 (int) close.size(), drill / 2 };
    };

    struct MOUNTED
    {
        double mount, spread, d;
    };

    auto mounted = [&]( const PHYS_PAD& pwr, const PHYS_PAD& gnd, double x, double y ) -> MOUNTED
    {
        MOUNT  a = viaFor( pwr ), b = viaFor( gnd );
        double mount = 0.6 * ( a.run + b.run ) + a.viaNh + b.viaNh + 0.15;   // + the pads' own loop
        double d = std::hypot( x - lx, y - ly );
        double spread = plane ? spreadH( plane->hMm * 1e-3, std::max( d, 0.5 ) * 1e-3, std::max( a.r, 0.1 ) * 1e-3, 0.25e-3 ) * 1e9
                              : 0.6 * d;
        return { mount, spread, d };
    };

    PDN_RESULT out;
    out.caps.clear();

    for( const PHYS_FP& f : m.footprints )
    {
        if( !Rx( f.ref, R"(^C\d)" ) || f.dnp )
            continue;

        const PHYS_PAD* pwr = nullptr;
        const PHYS_PAD* gnd = nullptr;

        for( int pi : f.pads )
        {
            if( !pwr && Bare( m.pads[pi].net ) == Bare( net ) )
                pwr = &m.pads[pi];

            if( !gnd && IsGround( m.pads[pi].net ) )
                gnd = &m.pads[pi];
        }

        if( !pwr || !gnd )
            continue;

        std::optional<double> c = ParseCap( f.value );

        if( !c )
            continue;

        PKG                   pk = packageOf( f.lib );
        std::optional<double> eslF = fieldNum( f, "ESL", 1e-9 );
        std::optional<double> esrF = fieldNum( f, "ESR", 1 );
        double                esl = eslF ? *eslF : pk.esl * 1e-9;
        double                esr = esrF ? *esrF : pk.name == "electrolytic" ? 0.3 : mlccEsr( *c );
        MOUNTED               mt = mounted( *pwr, *gnd, f.x, f.y );
        double                L = esl + ( mt.mount + mt.spread ) * 1e-9;

        PDN_CAP cap;
        cap.ref = f.ref;
        cap.valueF = *c;
        cap.package = pk.name;
        cap.esr = JR3( esr );
        cap.eslNh = JR2( esl * 1e9 );
        cap.mountNh = JR2( mt.mount );
        cap.spreadNh = JR2( mt.spread );
        cap.srfHz = JsRound( 1 / ( 2 * M_PI * std::sqrt( L * *c ) ) );
        cap.distanceMm = JR2( mt.d );
        cap.at = { JR2( f.x ), JR2( f.y ) };
        out.caps.push_back( cap );
    }

    if( out.caps.empty() )
        notes.push_back( Bare( net ) + " has no capacitor to ground on the board." );

    // the median mounting of the board's caps: what an added cap is assumed to get, placed beside the load
    double addMount = 1.2;

    if( !out.caps.empty() )
    {
        std::vector<double> q;

        for( const PDN_CAP& c : out.caps )
            q.push_back( c.mountNh );

        std::sort( q.begin(), q.end() );
        addMount = q[q.size() / 2];
    }

    double addSpread = plane ? spreadH( plane->hMm * 1e-3, 3e-3, 0.15e-3, 0.25e-3 ) * 1e9 : 1.8;

    // the sweep
    std::vector<double> freqs;

    for( double e = std::log10( std::min( fMin, 1e4 ) ); e <= 9 + 1e-9; e += 1.0 / 40 )
        freqs.push_back( std::pow( 10, e ) );

    double          vrmR = o.vrmR ? *o.vrmR : 0.005, vrmL = ( o.vrmLnH ? *o.vrmLnH : 30 ) * 1e-9;
    std::vector<BR> branches;

    for( const PDN_CAP& c : out.caps )
        branches.push_back( { c.esr, ( c.eslNh + c.mountNh + c.spreadNh ) * 1e-9, c.valueF } );

    if( plane )
        branches.push_back( { 0.001, 0.01e-9, plane->cNf * 1e-9 } );

    auto candBranch = [&]( double c, double esl ) -> BR
    {
        return { mlccEsr( c ), ( esl + addMount + addSpread ) * 1e-9, c };
    };

    for( const PDN_ADD& a : o.add )
    {
        std::optional<double> c = ParseCap( a.value );

        if( !c )
            throw ANALYSIS_ERROR( "add: " + a.value + " is not a capacitance." );

        PKG pk = !a.package.empty() ? packageOf( a.package ) : PKG{ "0402", 0.45 };

        for( int i = 0; i < std::max( 1, a.count ? a.count : 1 ); i++ )
            branches.push_back( candBranch( *c, pk.esl ) );
    }

    auto zOf = [&]( const std::vector<BR>& bs )
    {
        std::vector<double> z;
        z.reserve( freqs.size() );

        for( double f : freqs )
        {
            double w = 2 * M_PI * f;
            CX     y = cinv( { vrmR, w * vrmL } );

            for( const BR& b : bs )
                y = cadd( y, cinv( { b.r, w * b.l - 1 / ( w * b.c ) } ) );

            z.push_back( cabs( cinv( y ) ) );
        }

        return z;
    };

    auto band = [&]( size_t i ) { return freqs[i] >= fMin && freqs[i] <= fMax; };
    auto badness = [&]( const std::vector<double>& z )
    {
        double a = 0;

        for( size_t i = 0; i < z.size(); i++ )
            a += band( i ) && z[i] > target ? std::log( z[i] / target ) : 0;

        return a;
    };

    std::vector<double> z = zOf( branches );

    auto overs = [&]( const std::vector<double>& zz )
    {
        std::vector<PDN_OVER> res;
        bool                  open = false;

        for( size_t i = 0; i < zz.size(); i++ )
        {
            double v = zz[i];

            if( band( i ) && v > target )
            {
                if( !open )
                {
                    res.push_back( { JsRound( freqs[i] ), JsRound( freqs[i] ), v, JsRound( freqs[i] ) } );
                    open = true;
                }

                PDN_OVER& cur = res.back();
                cur.toHz = JsRound( freqs[i] );

                if( v > cur.peakOhm )
                {
                    cur.peakOhm = v;
                    cur.atHz = JsRound( freqs[i] );
                }
            }
            else
            {
                open = false;
            }
        }

        for( PDN_OVER& q : res )
            q.peakOhm = JR3( q.peakOhm );

        return res;
    };

    for( size_t i = 1; i + 1 < z.size(); i++ )
    {
        if( z[i] > z[i - 1] && z[i] >= z[i + 1] && freqs[i] <= 1e9 )
            out.peaks.push_back( { JsRound( freqs[i] ), JR3( z[i] ) } );
    }

    if( out.peaks.size() > 8 )
        out.peaks.resize( 8 );

    // suggestions: greedy, one part at a time
    if( o.suggest && badness( z ) > 0 )
    {
        std::vector<BR>                              cur = branches;
        std::vector<std::pair<std::string, int>>     picked;
        double                                       bad = badness( z );

        for( int n = 0; n < 40 && bad > 1e-9; n++ )
        {
            const CAND* best = nullptr;
            double      bestB = 0;

            for( const CAND& k : cands() )
            {
                std::vector<BR> trial = cur;
                trial.push_back( candBranch( k.c, k.esl ) );
                double b = badness( zOf( trial ) );

                if( !best || b < bestB - 1e-12 )
                {
                    best = &k;
                    bestB = b;
                }
            }

            if( !best || bestB >= bad - 1e-9 )
                break;

            cur.push_back( candBranch( best->c, best->esl ) );
            bool had = false;

            for( auto& e : picked )
            {
                if( e.first == best->v )
                {
                    e.second++;
                    had = true;
                }
            }

            if( !had )
                picked.push_back( { best->v, 1 } );

            bad = bestB;
        }

        out.zAfter = zOf( cur );

        for( const auto& [v, count] : picked )
        {
            const CAND* k = nullptr;

            for( const CAND& q : cands() )
            {
                if( q.v == v )
                    k = &q;
            }

            double      L = ( k->esl + addMount + addSpread ) * 1e-9;
            double      f = JsRound( 1 / ( 2 * M_PI * std::sqrt( L * k->c ) ) );
            std::string refs;

            for( size_t i = 0; i < loadRefs.size(); i++ )
                refs += ( i ? ", " : "" ) + loadRefs[i];

            PDN_SUGGESTION sg;
            sg.value = v + "F";
            sg.package = k->pkg;
            sg.count = count;
            sg.why = "resonates near " + ( f >= 1e6 ? Js( JR2( f / 1e6 ) ) + " MHz" : Js( JR2( f / 1e3 ) ) + " kHz" )
                     + " mounted as the board's own capacitors are; place beside " + refs + "'s " + Bare( net )
                     + " pins with a via to the plane at each pad";
            out.suggestions.push_back( sg );
        }

        std::stable_sort( out.suggestions.begin(), out.suggestions.end(),
                          []( const PDN_SUGGESTION& a, const PDN_SUGGESTION& b )
                          { return ParseCap( b.value ).value_or( 0 ) - ParseCap( a.value ).value_or( 0 ) < 0; } );
    }

    out.over = overs( z );
    out.net = Bare( net );
    out.volts = JR3( volts );
    out.targetOhm = JR3( target );
    out.fMax = fMax;
    out.load = loadRefs;
    out.plane = plane;
    out.freqs = freqs;

    for( double v : z )
        out.z.push_back( prec4( v ) );

    if( out.zAfter )
    {
        out.okAfter = badness( *out.zAfter ) < 1e-9;

        for( double& v : *out.zAfter )
            v = prec4( v );
    }

    out.ok = out.over.empty();
    out.notes = notes;
    return out;
}

} // namespace ANALYSIS
