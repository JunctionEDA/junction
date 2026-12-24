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

#include "thermal_3d.h"

#include "body_clearance.h"
#include "ir_drop.h"
#include "thermal_fv.h"
#include "thermal_map.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <map>
#include <numeric>
#include <regex>
#include <set>
#include <sstream>

using nlohmann::json;

namespace ANALYSIS
{

namespace
{

// conductivities, W/m K
const double K_CU = 385, K_DXY = 0.8, K_DZ = 0.3;
// K_ATTACH: the die attach (silver epoxy, 25 um), in series under every packaged die
const double K_ATTACH = 3.0, T_ATTACH = 0.025;
const double K_MOLD = 0.9, K_DIE = 148, K_FRAME = 260, K_JOINT = 58, K_SUB_XY = 30, K_SUB_Z = 1.5;
const double K_AIR = 0.026, K_PLASTIC = 0.3, K_ALUMINA = 25, K_MLCC = 3, K_FERRITE = 4, K_TERM = 60, K_LEAD = 150;
const double K_LAMINATE_XY = 8, K_LAMINATE_Z = 0.6;
const double MASK_R = 25e-6 / 0.2;   // 25 um of solder mask, m2K/W
const double EMIS_BOARD = 0.9, EMIS_BODY = 0.9;

const char* LINEAR_RE =
        R"(ldo|linear|ams1117|ap2112|ap7\d|tlv7\d|tlv1117|lm1117|lp2985|lp5907|lp38|xc62|me62|ht7|rt9\d|mcp17|ncp1117|ld1117|ld39|spx3819|mic5|tps7\d|tlv755|78\d\d|l78|79\d\d)";
const char* IN_PIN_RE = R"(^(VIN|IN|INPUT|VI|VCC_?IN|V_?IN\d*)$)";
const char* POWER_F = R"(^(power|pd|p_?d|power[ _-]?dissipation|dissipation|heat|watts?)$)";
const char* TMAX_F =
        R"(^(t_?max|tj_?max|max(imum)?[ _-]?temp(erature)?|temp(erature)?[ _-]?max|operating[ _-]?temp(erature)?([ _-]?range)?|temperature)$)";

bool reSearch( const std::string& s, const char* re )
{
    return std::regex_search( s, std::regex( re, std::regex::icase ) );
}

double num( const json& r, const char* k, double d )
{
    auto it = r.find( k );
    return it != r.end() && it->is_number() ? it->get<double>() : d;
}

std::map<std::string, double> numMap( const json& r, const char* k )
{
    std::map<std::string, double> out;
    auto                          it = r.find( k );

    if( it != r.end() && it->is_object() )
    {
        for( auto e = it->begin(); e != it->end(); ++e )
        {
            if( e->is_number() )
                out[e.key()] = e->get<double>();
        }
    }

    return out;
}

std::map<std::string, std::string> strMap( const json& r, const char* k )
{
    std::map<std::string, std::string> out;
    auto                               it = r.find( k );

    if( it != r.end() && it->is_object() )
    {
        for( auto e = it->begin(); e != it->end(); ++e )
        {
            if( e->is_string() )
                out[e.key()] = e->get<std::string>();
        }
    }

    return out;
}

double r2( double v )
{
    return std::round( v * 100 ) / 100;
}

double r3( double v )
{
    return std::round( v * 1000 ) / 1000;
}

/// One box of a part's package model, in the part's own frame (u along its body's first axis), mm above the
/// board's face the part sits on.
struct SOLID3
{
    enum ROLE { AIR, BODY, FRAME, JOINT, TERM, DIE } role = BODY;
    double u0 = 0, u1 = 0, v0 = 0, v1 = 0, z0 = 0, z1 = 0;
    double kxy = 1, kz = 1;
};

struct PART3
{
    int         fp = -1;   ///< PHYSICS footprint
    std::string ref, value, lib, cls, heightFrom;
    bool        back = false, rotated = false;
    double      watts = 0;
    std::string powerFrom = "none";
    double      cx = 0, cy = 0, ux = 1, uy = 0;   ///< body centre (mm) and first axis
    double      hu = 0.5, hv = 0.5, zb = 0, zt = 1;
    std::vector<SOLID3> solids;
    std::vector<std::pair<int, double>> heat;   ///< cells and their share
    std::vector<int> topCells, boardCells;
    std::vector<int> ringCells;   ///< the board's outer copper 1 mm outside the body (where JEDEC's psi-JB is read)
    double      limit = 125;
    std::string limitFrom = "default";
    bool        sink = false;

    double vx() const { return -uy; }
    double vy() const { return ux; }
    double U( double x, double y ) const { return ( x - cx ) * ux + ( y - cy ) * uy; }
    double V( double x, double y ) const { return ( x - cx ) * vx() + ( y - cy ) * vy(); }
};

int findEdge( const std::vector<double>& e, double v )
{
    // the cell holding v, or -1 outside
    if( v < e.front() || v > e.back() )
        return -1;

    int i = (int) ( std::upper_bound( e.begin(), e.end(), v ) - e.begin() ) - 1;
    return std::min( std::max( i, 0 ), (int) e.size() - 2 );
}

/// Lines in [lo, hi]: the given ones, every gap no wider than the local limit (hMax, or a refine region's
/// [from, to, size]), the cells growing 1.5x a step away from small ones, none closer than eps.
std::vector<double> buildLines( double lo, double hi, std::vector<double> must,
                                const std::vector<std::array<double, 3>>& refine, double hMax, double eps )
{
    // a refine region's ends are lines too, so its limit stays inside it
    for( const auto& r : refine )
    {
        must.push_back( r[0] );
        must.push_back( r[1] );
    }

    must.push_back( lo );
    must.push_back( hi );
    std::sort( must.begin(), must.end() );
    std::vector<double> base;

    for( double v : must )
    {
        if( v < lo - 1e-9 || v > hi + 1e-9 )
            continue;

        v = std::min( std::max( v, lo ), hi );

        if( base.empty() || v - base.back() > eps )
            base.push_back( v );
        else if( v == hi )
            base.back() = hi;
    }

    auto limitAt = [&]( double a, double b ) -> double
    {
        double h = hMax;

        for( const auto& r : refine )
        {
            if( r[0] < b && r[1] > a )
                h = std::min( h, r[2] );
        }

        return h;
    };

    // the cell size wanted at each given line: no larger than the gaps beside it or the local limit
    const size_t        nb = base.size();
    std::vector<double> want( nb, hMax );

    for( size_t i = 0; i < nb; i++ )
    {
        if( i > 0 )
            want[i] = std::min( { want[i], base[i] - base[i - 1], limitAt( base[i - 1], base[i] ) } );

        if( i + 1 < nb )
            want[i] = std::min( { want[i], base[i + 1] - base[i], limitAt( base[i], base[i + 1] ) } );
    }

    // fill each gap from both ends, the cells growing 1.5x a step up to the local limit, so a fine cell next to a
    // coarse region costs a few lines and not a uniform fine run
    std::vector<double> out;
    out.push_back( base[0] );

    for( size_t i = 0; i + 1 < nb; i++ )
    {
        const double a = base[i], b = base[i + 1], lim = limitAt( a, b );
        double       ha = std::min( want[i], lim ), hb = std::min( want[i + 1], lim );
        std::vector<double> left, right;
        double              x = a, y = b;

        while( true )
        {
            double gap = y - x;

            if( gap <= std::max( ha, hb ) * 1.25 )
                break;

            if( ha <= hb )
            {
                x += ha;
                left.push_back( x );
                ha = std::min( ha * 1.5, lim );
            }
            else
            {
                y -= hb;
                right.push_back( y );
                hb = std::min( hb * 1.5, lim );
            }
        }

        // a middle gap left too thin against its neighbours: drop the line beside it
        double gap = y - x;

        if( gap < 0.4 * std::min( ha, hb ) )
        {
            if( !left.empty() )
                left.pop_back();
            else if( !right.empty() )
                right.pop_back();
        }

        for( double v : left )
            out.push_back( v );

        for( auto it = right.rbegin(); it != right.rend(); ++it )
            out.push_back( *it );

        out.push_back( b );
    }

    return out;
}

struct BUILD
{
    const PHYSICS*      m = nullptr;
    std::vector<double> xs, ys, zs;   ///< mm (z up, the board's front face at 0)
    FV::MODEL           fv;
    std::vector<uint8_t> inBoard;     ///< per column
    std::vector<int>    owner;        ///< per cell: part index, -1 board or nothing
    int                 nx = 0, ny = 0, nz = 0;
    double              total = 1.6;
    std::vector<int>    cuK;          ///< the z cell of each copper layer (-1 when the grid has none)

    int Col( double x, double y ) const
    {
        int i = findEdge( xs, x ), j = findEdge( ys, y );
        return i < 0 || j < 0 ? -1 : i + nx * j;
    }

    int Cell( int col, int k ) const { return col + nx * ny * k; }

    double Xc( int i ) const { return ( xs[i] + xs[i + 1] ) / 2; }
    double Yc( int j ) const { return ( ys[j] + ys[j + 1] ) / 2; }
    double Zc( int k ) const { return ( zs[k] + zs[k + 1] ) / 2; }
};

/// The package class: how the inside of the part is modelled.
std::string classOf( const std::string& lib, const std::string& ref, int pads, bool allTh, bool ep )
{
    std::string name = lib.substr( lib.find( ':' ) == std::string::npos ? 0 : lib.find( ':' ) + 1 );

    if( reSearch( name, R"(WLCSP|DSBGA|CSP|Flip.?Chip|^Die|BareDie)" ) )
        return "bare_die";

    if( reSearch( name, R"(BGA|LGA)" ) )
        return "bga";

    if( allTh && pads > 0 )
        return "tht";

    if( reSearch( name, R"(QFN|DFN|SON|PowerPAD|HTSSOP|HSOP|HSOIC|_EP|EP\d|ExposedPad|Exposed|TO-252|TO-263|TO-268|DPAK|D2PAK|SOT-223|PowerSO|LFPAK|PQFN|PowerDI|SO-8FL|PowerFLAT|TDSON|TSDSON|SuperSO)" )
        || ep )
        return "exposed_pad";

    if( reSearch( name, R"(^(R|C|L|D|LED|Fuse|F|FB|CP|Ferrite)_?\d{4}|_0[0-9]{3}_|_1[0-9]{3}_|_2[0-9]{3}_|^R_|^C_|^L_|^LED_|^D_|^Fuse_|0201|0402|0603|0805|1206|1210|1812|2010|2512)" )
        && pads <= 3 && !reSearch( name, R"(SOT|SOD-123|SMA|SMB|SMC|PowerDI)" ) )
        return "chip";

    if( reSearch( name, R"(SOIC|SOP|SSOP|TSSOP|MSOP|QFP|LQFP|TQFP|VSSOP|SOT|SC-70|SC-88|SOD|PLCC|SMA|SMB|SMC|TSOT|SC-74|US8|VSON)" ) )
        return "leaded";

    if( reSearch( name, R"(Module|WROOM|WROVER|MINI|Castellated|RFM|Raspberry|Pico)" ) )
        return "module";

    if( pads <= 3 && reSearch( ref, R"(^(R|C|L|FB|F)\d)" ) )
        return "chip";

    return "body";
}

} // namespace


std::string Thermal3dPackageClass( const std::string& aLib, const std::string& aRef, int aPads, bool aAllThruHole,
                                   bool aHasExposedPad )
{
    return classOf( aLib, aRef, aPads, aAllThruHole, aHasExposedPad );
}


namespace
{

/// Fill the package model of a part from its body, pads and class.
void packageModel( PART3& p, const PHYSICS& m, const std::map<std::string, double>& dieFrac )
{
    const PHYS_FP& f = m.footprints[p.fp];
    double         H = std::max( 0.1, p.zt );
    double         hu = p.hu, hv = p.hv;

    // the pads in the part's frame
    struct LP
    {
        double u0, u1, v0, v1;
        bool   th;
    };

    std::vector<LP> lp;
    int             epIdx = -1;
    double          epArea = 0;
    int             sideLi = p.back ? (int) m.copper.size() - 1 : 0;

    for( int pi : f.pads )
    {
        const PHYS_PAD& pd = m.pads[pi];
        const RINGS&    rings = m.PadRings( pi, sideLi );
        LP              l{ INFINITY, -INFINITY, INFINITY, -INFINITY, pd.thruHole };

        for( const RING& r : rings )
        {
            for( const PT& q : r )
            {
                double u = p.U( q.x, q.y ), v = p.V( q.x, q.y );
                l.u0 = std::min( l.u0, u );
                l.u1 = std::max( l.u1, u );
                l.v0 = std::min( l.v0, v );
                l.v1 = std::max( l.v1, v );
            }
        }

        if( !std::isfinite( l.u0 ) )
        {
            double u = p.U( pd.x, pd.y ), v = p.V( pd.x, pd.y );
            l = { u - pd.w / 2, u + pd.w / 2, v - pd.h / 2, v + pd.h / 2, pd.thruHole };
        }

        double a = ( l.u1 - l.u0 ) * ( l.v1 - l.v0 );

        if( !pd.thruHole && a > epArea )
        {
            epArea = a;
            epIdx = (int) lp.size();
        }

        lp.push_back( l );
    }

    double bodyArea = 4 * hu * hv;

    // an exposed pad: the largest pad, a fifth of the body or more, under the body or on its edge (a tab)
    bool ep = epIdx >= 0 && lp.size() >= 3 && epArea >= 0.2 * bodyArea;

    if( p.cls.empty() )
    {
        bool allTh = !lp.empty() && std::all_of( lp.begin(), lp.end(), []( const LP& l ) { return l.th; } );
        p.cls = classOf( f.lib, f.ref, (int) lp.size(), allTh, ep );
    }

    auto add = [&]( SOLID3::ROLE role, double u0, double u1, double v0, double v1, double z0, double z1, double kxy,
                    double kz )
    {
        if( u1 - u0 > 1e-6 && v1 - v0 > 1e-6 && z1 - z0 > 1e-6 )
            p.solids.push_back( { role, u0, u1, v0, v1, z0, z1, kxy, kz } );
    };

    auto underBody = [&]( const LP& l ) -> bool
    {
        return l.u1 > -hu && l.u0 < hu && l.v1 > -hv && l.v0 < hv;
    };

    double dieF = 0.5;
    auto   df = dieFrac.find( p.ref );

    if( df != dieFrac.end() && df->second > 0 && df->second <= 1 )
        dieF = df->second;

    const std::string& c = p.cls;

    if( c == "chip" )
    {
        double zb = std::min( 0.03, H * 0.1 );
        double k = reSearch( f.ref, "^R" ) ? K_ALUMINA : reSearch( f.ref, "^(L|FB)" ) ? K_FERRITE
                   : reSearch( f.ref, "^C" )                                         ? K_MLCC
                                                                                     : K_MOLD;
        add( SOLID3::AIR, -hu, hu, -hv, hv, 0, zb, K_AIR, K_AIR );
        add( SOLID3::BODY, -hu, hu, -hv, hv, zb, H, k, k );

        for( const LP& l : lp )
        {
            // the solder under the termination, and the termination itself up the end of the body
            double u0 = std::max( l.u0, -hu ), u1 = std::min( l.u1, hu ), v0 = std::max( l.v0, -hv ), v1 = std::min( l.v1, hv );
            add( SOLID3::JOINT, l.u0, l.u1, l.v0, l.v1, 0, zb, K_JOINT, K_JOINT );
            add( SOLID3::TERM, u0, u1, v0, v1, zb, H, K_TERM, K_TERM );
        }

        // a passive heats in its body (a resistor's film, a coil's winding)
        add( SOLID3::DIE, -hu * 0.6, hu * 0.6, -hv, hv, zb + ( H - zb ) * 0.5, H, k, k );
        p.zb = zb;
        return;
    }

    if( c == "bare_die" )
    {
        double zb = std::min( 0.15, H * 0.3 );
        add( SOLID3::AIR, -hu, hu, -hv, hv, 0, zb, K_AIR, K_AIR );

        for( const LP& l : lp )
            add( SOLID3::JOINT, l.u0, l.u1, l.v0, l.v1, 0, zb, K_JOINT, K_JOINT );

        add( SOLID3::DIE, -hu, hu, -hv, hv, zb, H, K_DIE, K_DIE );
        p.zb = zb;
        return;
    }

    if( c == "bga" )
    {
        bool   lga = reSearch( f.lib, "LGA" );
        double zb = std::min( lga ? 0.05 : 0.25, H * 0.3 );
        double sub = std::min( 0.35, ( H - zb ) * 0.35 );
        double dieT = std::min( 0.3, ( H - zb - sub ) * 0.6 );
        add( SOLID3::AIR, -hu, hu, -hv, hv, 0, zb, K_AIR, K_AIR );

        for( const LP& l : lp )
            add( SOLID3::JOINT, l.u0, l.u1, l.v0, l.v1, 0, zb, K_JOINT, K_JOINT );

        add( SOLID3::FRAME, -hu, hu, -hv, hv, zb, zb + sub, K_SUB_XY, K_SUB_Z );
        add( SOLID3::BODY, -hu, hu, -hv, hv, zb + sub, H, K_MOLD, K_MOLD );
        double du = hu * std::sqrt( dieF ), dv = hv * std::sqrt( dieF );
        add( SOLID3::JOINT, -du, du, -dv, dv, zb + sub, zb + sub + T_ATTACH, K_ATTACH, K_ATTACH );
        add( SOLID3::DIE, -du, du, -dv, dv, zb + sub + T_ATTACH, zb + sub + dieT, K_DIE, K_DIE );
        p.zb = zb;
        return;
    }

    if( c == "exposed_pad" || c == "leaded" )
    {
        bool   epc = c == "exposed_pad" && epIdx >= 0;
        double zb = epc ? std::min( 0.05, H * 0.1 ) : std::min( 0.1, H * 0.15 );
        double frameT = std::min( 0.2, ( H - zb ) * 0.25 );
        double z0 = zb, z1 = zb + frameT;
        double dieT = std::min( 0.25, ( H - z1 ) * 0.5 );
        add( SOLID3::AIR, -hu, hu, -hv, hv, 0, zb, K_AIR, K_AIR );
        add( SOLID3::BODY, -hu, hu, -hv, hv, zb, H, K_MOLD, K_MOLD );

        double du = std::max( 0.2, std::min( hu - 0.1, hu * std::sqrt( dieF ) ) );
        double dv = std::max( 0.2, std::min( hv - 0.1, hv * std::sqrt( dieF ) ) );

        if( epc )
        {
            const LP& e = lp[epIdx];

            // the paddle: the exposed pad's extent, and the die's, both on the frame level
            double pu0 = std::min( e.u0, -du ), pu1 = std::max( e.u1, du ), pv0 = std::min( e.v0, -dv ), pv1 = std::max( e.v1, dv );

            // a tab pad off the body (DPAK) brings its metal out to the pad
            add( SOLID3::JOINT, e.u0, e.u1, e.v0, e.v1, 0, zb, K_JOINT, K_JOINT );
            add( SOLID3::FRAME, pu0, pu1, pv0, pv1, z0, z1, K_FRAME, K_FRAME );

            if( e.u1 > hu || e.u0 < -hu || e.v1 > hv || e.v0 < -hv )
                add( SOLID3::FRAME, e.u0, e.u1, e.v0, e.v1, zb, z1, K_FRAME, K_FRAME );

            // a die no larger than the paddle
            du = std::min( du, ( pu1 - pu0 ) / 2 );
            dv = std::min( dv, ( pv1 - pv0 ) / 2 );
            double mu = ( pu0 + pu1 ) / 2, mv = ( pv0 + pv1 ) / 2;
            mu = std::min( std::max( mu, -hu + du ), hu - du );
            mv = std::min( std::max( mv, -hv + dv ), hv - dv );
            add( SOLID3::JOINT, mu - du, mu + du, mv - dv, mv + dv, z1, z1 + T_ATTACH, K_ATTACH, K_ATTACH );
            add( SOLID3::DIE, mu - du, mu + du, mv - dv, mv + dv, z1 + T_ATTACH, z1 + dieT, K_DIE, K_DIE );
        }
        else
        {
            // a gull-wing or J-lead part: the paddle under the die and leads to every pad on the frame level
            add( SOLID3::FRAME, -du, du, -dv, dv, z0, z1, K_FRAME, K_FRAME );
            add( SOLID3::JOINT, -du, du, -dv, dv, z1, z1 + T_ATTACH, K_ATTACH, K_ATTACH );
            add( SOLID3::DIE, -du, du, -dv, dv, z1 + T_ATTACH, z1 + dieT, K_DIE, K_DIE );
        }

        for( size_t i = 0; i < lp.size(); i++ )
        {
            if( epc && (int) i == epIdx )
                continue;

            const LP& l = lp[i];
            double    pu = ( l.u0 + l.u1 ) / 2, pv = ( l.v0 + l.v1 ) / 2;

            // the joint, and the foot rising to the frame level
            add( SOLID3::JOINT, l.u0, l.u1, l.v0, l.v1, 0, std::min( zb, 0.05 ), K_JOINT, K_JOINT );
            add( SOLID3::TERM, l.u0, l.u1, l.v0, l.v1, std::min( zb, 0.05 ), z1, K_LEAD * 0.6, K_LEAD * 0.6 );

            // the lead from its foot in towards the paddle along the frame (the bond wire is lumped in)
            bool   alongU = std::fabs( pu ) / std::max( hu, 1e-3 ) > std::fabs( pv ) / std::max( hv, 1e-3 );
            double w = alongU ? ( l.v1 - l.v0 ) * 0.6 : ( l.u1 - l.u0 ) * 0.6;
            double kl = K_LEAD * 0.5;

            if( alongU )
            {
                double a = pu > 0 ? du : l.u0, b = pu > 0 ? l.u1 : -du;
                add( SOLID3::TERM, std::min( a, b ), std::max( a, b ), pv - w / 2, pv + w / 2, z0, z1, kl, kl );
            }
            else
            {
                double a = pv > 0 ? dv : l.v0, b = pv > 0 ? l.v1 : -dv;
                add( SOLID3::TERM, pu - w / 2, pu + w / 2, std::min( a, b ), std::max( a, b ), z0, z1, kl, kl );
            }
        }

        p.zb = zb;
        return;
    }

    if( c == "module" )
    {
        // a module: its own laminate with the chips and the shield on it; heat in the laminate's top half
        double zb = std::min( 0.05, H * 0.1 );
        double lam = std::min( 0.8, ( H - zb ) * 0.35 );
        add( SOLID3::AIR, -hu, hu, -hv, hv, 0, zb, K_AIR, K_AIR );

        for( const LP& l : lp )
        {
            if( underBody( l ) )
                add( SOLID3::JOINT, l.u0, l.u1, l.v0, l.v1, 0, zb, K_JOINT, K_JOINT );
        }

        add( SOLID3::BODY, -hu, hu, -hv, hv, zb + lam, H, K_MOLD * 2, K_MOLD * 2 );
        add( SOLID3::FRAME, -hu, hu, -hv, hv, zb, zb + lam, K_LAMINATE_XY * 3, K_LAMINATE_Z * 3 );
        add( SOLID3::DIE, -hu * 0.5, hu * 0.5, -hv * 0.5, hv * 0.5, zb + lam * 0.5, zb + lam, K_LAMINATE_XY * 3,
             K_LAMINATE_Z * 3 );
        p.zb = zb;
        return;
    }

    // a through-hole part or any other body: stands on its pins (or joints), heats in its lower half
    double zb = c == "tht" ? std::min( 0.5, H * 0.2 ) : std::min( 0.05, H * 0.1 );
    double k = reSearch( f.ref, "^(L|T)" ) ? K_FERRITE : reSearch( f.ref, "^(J|P|CN|SW|BT|K)" ) ? K_PLASTIC : 1.0;
    add( SOLID3::BODY, -hu, hu, -hv, hv, zb, H, k, k );

    for( const LP& l : lp )
    {
        if( !underBody( l ) )
            continue;

        if( l.th )
        {
            double s = std::min( l.u1 - l.u0, l.v1 - l.v0 ) * 0.3;
            double pu = ( l.u0 + l.u1 ) / 2, pv = ( l.v0 + l.v1 ) / 2;
            add( SOLID3::TERM, pu - s, pu + s, pv - s, pv + s, 0, zb + ( H - zb ) * 0.3, K_LEAD, K_LEAD );
        }
        else
        {
            add( SOLID3::JOINT, l.u0, l.u1, l.v0, l.v1, 0, zb, K_JOINT, K_JOINT );
        }
    }

    add( SOLID3::DIE, -hu * 0.5, hu * 0.5, -hv * 0.5, hv * 0.5, zb, zb + ( H - zb ) * 0.5, k, k );
    p.zb = zb;
}


json mapJson( const LAYER_MAP& mp )
{
    json v = json::array();

    for( float f : mp.v )
        v.push_back( std::isfinite( f ) ? json( std::round( f * 100 ) / 100 ) : json( nullptr ) );

    return { { "layer", mp.layer }, { "x0", mp.x0 }, { "y0", mp.y0 }, { "h", mp.h }, { "nx", mp.nx }, { "ny", mp.ny }, { "v", v } };
}

} // namespace


THERMAL3D_INPUT Thermal3dRead( const BOARD* aBoard )
{
    THERMAL3D_INPUT in;
    in.phys = ReadBoard( aBoard );

    for( const CU_LAYER& c : in.phys->copper )
        in.total = std::max( in.total, c.z + c.t );

    if( !( in.total > 0.05 ) )
    {
        in.total = in.phys->thickness > 0 ? in.phys->thickness : 1.6;
        in.totalAssumed = true;
    }

    in.bodies = BodyParts( aBoard, in.total );
    return in;
}


json Thermal3dJson( const BOARD* aBoard, const json& aRequest )
{
    THERMAL3D_INPUT in = Thermal3dRead( aBoard );
    return Thermal3dSolve( in, aRequest );
}


json Thermal3dSolve( const THERMAL3D_INPUT& aIn, const json& r )
{
    auto t0 = std::chrono::steady_clock::now();
    const PHYSICS&           m = *aIn.phys;
    const int                L = (int) m.copper.size();

    if( !L )
        throw ANALYSIS_ERROR( "The board has no copper layer." );

    std::vector<std::string> assumed, notes;
    json                     findings = json::array();

    auto finding = [&]( const std::string& rule, const std::string& level, const std::string& text, double x = NAN,
                        double y = NAN )
    {
        json j = { { "rule", rule }, { "level", level }, { "text", text } };

        if( std::isfinite( x ) )
            j["at"] = json::array( { r3( x ), r3( y ) } );

        findings.push_back( j );
    };

    if( m.stack.assumed )
        assumed.push_back( "the stackup (none is set: " + m.stack.text + ")" );

    if( m.unfilledZones )
        finding( "zones.unfilled", "warning",
                 std::to_string( m.unfilledZones ) + ( m.unfilledZones > 1 ? " zones are" : " zone is" )
                         + " not filled, so their copper does not spread the heat. Fill the zones and run it again." );

    // ---- options
    const double ambient = num( r, "ambient_c", 25 );
    const double airflow = std::max( 0.0, num( r, "airflow_ms", 0 ) );
    const std::string flowDir = r.value( "airflow_dir", std::string( "x" ) );
    const std::string orientation = r.value( "orientation", std::string( "flat" ) );
    const std::string resolution = r.value( "resolution", std::string( "normal" ) );
    const double plating = num( r, "plating", 0.025 );
    const double boardMax = num( r, "board_max_c", 105 );
    const bool   bodiesAll = r.value( "bodies", std::string( "all" ) ) != "powered";
    const bool   wantCoupling = r.value( "coupling", true );
    const int    maxCoupling = (int) num( r, "coupling_max", 24 );
    const bool   wantMaps = r.value( "maps", false );
    std::map<std::string, double>      given = numMap( r, "powers" );
    std::map<std::string, double>      limits = numMap( r, "limits" );
    std::map<std::string, double>      heights = numMap( r, "heights" );
    std::map<std::string, double>      dieFrac = numMap( r, "die_fraction" );
    std::map<std::string, std::string> packages = strMap( r, "packages" );
    std::set<std::string>              insulate;

    if( r.contains( "insulate" ) && r["insulate"].is_array() )
    {
        for( const json& e : r["insulate"] )
        {
            if( e.is_string() )
                insulate.insert( e.get<std::string>() );
        }
    }

    for( const auto& [k, v] : given )
    {
        if( !( v >= 0 ) )
            throw ANALYSIS_ERROR( "The power of " + k + " must be in watts." );
    }

    // ---- the board's extent
    double bx0 = INFINITY, by0 = INFINITY, bx1 = -INFINITY, by1 = -INFINITY;
    RINGS  outline = m.outline;

    for( const RING& rg : outline )
    {
        for( const PT& p : rg )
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

        assumed.push_back( "the board's extent (there is no Edge.Cuts outline: the parts' area and 3 mm round it)" );
        outline.clear();
    }

    const double W = bx1 - bx0, Hh = by1 - by0;

    // ---- the stackup, z up from the board's back face... kept with the front face at 0 and the back at -total
    const double total = aIn.total;

    if( aIn.totalAssumed )
        assumed.push_back( "1.6 mm of FR-4 between the outer layers" );

    // ---- the parts: bodies, power, classes
    const std::vector<BODY_PART>& bodies = aIn.bodies;
    std::vector<PART3>     parts;
    std::map<std::string, int> fpOf;

    for( size_t i = 0; i < m.footprints.size(); i++ )
        fpOf.emplace( m.footprints[i].ref, (int) i );

    for( const auto& [k, v] : given )
    {
        if( !fpOf.count( k ) )
            throw ANALYSIS_ERROR( "There is no part " + k + " on the board." );
    }

    int estimated = 0, rotatedN = 0;

    for( const BODY_PART& b : bodies )
    {
        auto it = fpOf.find( b.ref );

        if( it == fpOf.end() || b.boxes.empty() )
            continue;

        const PHYS_FP& f = m.footprints[it->second];
        PART3          p;
        p.fp = it->second;
        p.ref = f.ref;
        p.value = f.value;
        p.lib = f.lib;
        p.back = b.back;

        // power: given, a Power field, else none (a linear regulator's comes from its rail below)
        if( given.count( f.ref ) )
        {
            p.watts = given[f.ref];
            p.powerFrom = "given";
        }
        else
        {
            std::string fv = f.Field( POWER_F );
            double      w = fv.empty() ? -1 : ParseWatts( fv );

            if( w > 0 )
            {
                p.watts = w;
                p.powerFrom = "field";
            }
        }

        if( !bodiesAll && !( p.watts > 0 ) && !packages.count( f.ref ) )
            continue;

        // the body: the largest of its boxes gives the frame; all of them give the extent
        size_t big = 0;
        double bigV = -1;

        for( size_t k = 0; k < b.boxes.size(); k++ )
        {
            double v = b.boxes[k].h[0] * b.boxes[k].h[1] * b.boxes[k].h[2];

            if( v > bigV )
            {
                bigV = v;
                big = k;
            }
        }

        const BOX3& bx = b.boxes[big];
        p.cx = bx.c[0];
        p.cy = bx.c[1];
        p.ux = bx.ax[0][0];
        p.uy = bx.ax[0][1];
        double nrm = std::hypot( p.ux, p.uy );

        if( nrm < 1e-9 )
        {
            p.ux = 1;
            p.uy = 0;
        }
        else
        {
            p.ux /= nrm;
            p.uy /= nrm;
        }

        // square to the grid when within a degree, else drawn cell by cell (rotated)
        double ang = std::atan2( p.uy, p.ux );
        double q90 = std::round( ang / ( M_PI / 2 ) ) * ( M_PI / 2 );

        if( std::fabs( ang - q90 ) < M_PI / 180 )
        {
            p.ux = std::round( std::cos( q90 ) );
            p.uy = std::round( std::sin( q90 ) );
        }
        else
        {
            p.rotated = true;
            rotatedN++;
        }

        p.hu = std::max( 0.05, bx.h[0] );
        p.hv = std::max( 0.05, bx.h[1] );

        if( std::fabs( p.ux ) < 0.5 && std::fabs( bx.ax[0][1] ) < 0.5 )
            std::swap( p.hu, p.hv );

        p.zt = std::max( 0.1, b.height );
        p.heightFrom = b.source;

        if( heights.count( f.ref ) && heights[f.ref] > 0 )
        {
            p.zt = heights[f.ref];
            p.heightFrom = "given";
        }

        if( p.heightFrom == "estimate" )
            estimated++;

        if( packages.count( f.ref ) )
            p.cls = packages[f.ref];

        parts.push_back( p );
    }

    // ---- the rails (supply copper's Joule heat) and linear regulators' power from them
    std::vector<IR_OPTIONS> rails;
    auto                    railIt = r.find( "rails" );

    if( railIt != r.end() && railIt->is_object() )
    {
        for( auto e = railIt->begin(); e != railIt->end(); ++e )
        {
            IR_OPTIONS opt;
            opt.net = e.key();
            opt.tempC = ambient;
            opt.plating = plating;
            opt.cell = 0.25;

            if( e->is_number() )
                opt.current = e->get<double>();
            else if( e->is_object() )
            {
                opt.current = num( *e, "current", -1 );
                opt.volts = num( *e, "volts", -1 );
                opt.cell = num( *e, "cell", 0.25 );

                if( e->contains( "loads" ) && ( *e )["loads"].is_object() )
                {
                    for( auto l = ( *e )["loads"].begin(); l != ( *e )["loads"].end(); ++l )
                    {
                        if( l->is_number() )
                            opt.loads.emplace_back( l.key(), l->get<double>() );
                    }
                }

                if( e->contains( "source" ) )
                {
                    const json& s = ( *e )["source"];

                    if( s.is_string() )
                        opt.source.push_back( s.get<std::string>() );
                    else if( s.is_array() )
                    {
                        for( const json& x : s )
                        {
                            if( x.is_string() )
                                opt.source.push_back( x.get<std::string>() );
                        }
                    }
                }
            }
            else
            {
                throw ANALYSIS_ERROR( "The rail " + opt.net + " needs a current in amps, or {loads, source}." );
            }

            if( opt.current <= 0 && opt.loads.empty() )
                throw ANALYSIS_ERROR( "Say what " + opt.net + " carries: " + opt.net + "=0.5 (A) or its loads." );

            rails.push_back( opt );
        }
    }

    std::vector<std::unique_ptr<IR_RESULT>> irs;
    json                                    railOut = json::array();

    auto runRails = [&]( const std::function<double( int, double, double )>& aTemp )
    {
        irs.clear();

        for( const IR_OPTIONS& spec : rails )
        {
            IR_OPTIONS opt = spec;

            if( aTemp )
                opt.tempAt = aTemp;

            try
            {
                irs.push_back( std::make_unique<IR_RESULT>( IrDrop( m, opt ) ) );
            }
            catch( const ANALYSIS_ERROR& e )
            {
                if( !aTemp )
                    notes.push_back( Bare( spec.net ) + ": " + e.what() );

                irs.push_back( nullptr );
            }
        }
    };

    if( !rails.empty() )
    {
        runRails( nullptr );

        for( size_t i = 0; i < rails.size(); i++ )
        {
            const IR_RESULT* ir = irs[i].get();

            if( !ir || ir->source.empty() )
                continue;

            std::string ref = ir->source[0].substr( 0, ir->source[0].find( '.' ) );

            for( PART3& p : parts )
            {
                if( p.ref != ref || p.powerFrom != "none" )
                    continue;

                const PHYS_FP& f = m.footprints[p.fp];

                if( !reSearch( f.lib + " " + f.value, LINEAR_RE ) )
                    continue;

                double vin = -1;

                for( int pi : f.pads )
                {
                    const PHYS_PAD& pd = m.pads[pi];

                    if( std::regex_match( pd.pinFunction, std::regex( IN_PIN_RE, std::regex::icase ) ) && !pd.net.empty()
                        && !IsGround( pd.net ) )
                    {
                        vin = VoltsOf( pd.net );
                        break;
                    }
                }

                if( vin > ir->volts )
                {
                    p.watts = ( vin - ir->volts ) * ir->current;
                    p.powerFrom = "regulator";
                    assumed.push_back( ref + "'s power: a linear regulator, (" + Num( vin ) + " - " + Num( ir->volts )
                                       + " V) x " + Num( ir->current ) + " A = " + Num( r2( p.watts * 1000 ), 2 ) + " mW" );
                }
                else
                {
                    notes.push_back( ref + " looks like a linear regulator, but the voltage of its input pin's net does "
                                           "not show in its name: give its power." );
                }
            }
        }
    }

    // given parts without a body (no outline to stand on) still heat the board: a small body over their pads
    for( const auto& [ref, w] : given )
    {
        if( std::any_of( parts.begin(), parts.end(), [&]( const PART3& p ) { return p.ref == ref; } ) )
            continue;

        const PHYS_FP& f = m.footprints[fpOf[ref]];
        double         x0 = INFINITY, y0 = INFINITY, x1 = -INFINITY, y1 = -INFINITY;

        for( int pi : f.pads )
        {
            x0 = std::min( x0, m.pads[pi].x - m.pads[pi].w / 2 );
            x1 = std::max( x1, m.pads[pi].x + m.pads[pi].w / 2 );
            y0 = std::min( y0, m.pads[pi].y - m.pads[pi].h / 2 );
            y1 = std::max( y1, m.pads[pi].y + m.pads[pi].h / 2 );
        }

        if( !std::isfinite( x0 ) )
            continue;

        PART3 p;
        p.fp = fpOf[ref];
        p.ref = ref;
        p.value = f.value;
        p.lib = f.lib;
        p.back = f.back;
        p.watts = w;
        p.powerFrom = "given";
        p.cx = ( x0 + x1 ) / 2;
        p.cy = ( y0 + y1 ) / 2;
        p.hu = std::max( 0.1, ( x1 - x0 ) / 2 );
        p.hv = std::max( 0.1, ( y1 - y0 ) / 2 );
        p.zt = 1;
        p.heightFrom = "estimate";
        estimated++;
        parts.push_back( p );
    }

    if( estimated )
        assumed.push_back( std::to_string( estimated ) + ( estimated > 1 ? " parts' heights" : " part's height" )
                           + " from their class and size (give a Height field or a 3D model)" );

    if( rotatedN )
        notes.push_back( std::to_string( rotatedN ) + ( rotatedN > 1 ? " parts are" : " part is" )
                         + " turned off the grid's axes: their bodies are drawn cell by cell." );

    for( PART3& p : parts )
        packageModel( p, m, dieFrac );

    bool anyHeat = std::any_of( parts.begin(), parts.end(), []( const PART3& p ) { return p.watts > 0; } );
    auto extraIt = r.find( "sources" );
    bool anyExtra = extraIt != r.end() && extraIt->is_array() && !extraIt->empty();

    if( !anyHeat && rails.empty() && !anyExtra )
        throw ANALYSIS_ERROR( "Nothing heats the board: give each part's power (U1=0.5, or a Power field on the part) or "
                              "the current of a supply net (3V3=0.5)." );

    // ---- the grid in x and y: the board's extent, finer round the parts that make heat
    double target = resolution == "coarse" ? 4000 : resolution == "fine" ? 40000 : resolution == "extra_fine" ? 100000 : 12000;
    double h0 = num( r, "cell", -1 );

    if( !( h0 > 0 ) )
        h0 = std::max( 0.2, std::min( 3.0, std::sqrt( W * Hh / target ) ) );

    std::vector<double>                 mustX, mustY;
    std::vector<std::array<double, 3>>  refX, refY;

    auto solidBox = [&]( const PART3& p, const SOLID3& s, double& x0, double& y0, double& x1, double& y1 )
    {
        x0 = y0 = INFINITY;
        x1 = y1 = -INFINITY;

        for( double u : { s.u0, s.u1 } )
        {
            for( double v : { s.v0, s.v1 } )
            {
                double x = p.cx + u * p.ux + v * p.vx(), y = p.cy + u * p.uy + v * p.vy();
                x0 = std::min( x0, x );
                x1 = std::max( x1, x );
                y0 = std::min( y0, y );
                y1 = std::max( y1, y );
            }
        }
    };

    for( const PART3& p : parts )
    {
        bool hot = p.watts > 0 || ( given.count( p.ref ) > 0 );

        if( !hot )
            continue;

        double bodyMin = 2 * std::min( p.hu, p.hv );
        double fine = std::max( 0.06, std::min( h0 / 2, bodyMin / ( resolution == "coarse" ? 8 : 16 ) ) );

        for( const SOLID3& s : p.solids )
        {
            double x0, y0, x1, y1;
            solidBox( p, s, x0, y0, x1, y1 );

            // a coarse grid follows the bodies, dies and pads only: each pin's own edges would split it finely
            bool lead = s.role == SOLID3::TERM || s.role == SOLID3::JOINT;

            if( !p.rotated && !( lead && resolution == "coarse" ) )
            {
                mustX.push_back( x0 );
                mustX.push_back( x1 );
                mustY.push_back( y0 );
                mustY.push_back( y1 );
            }
        }

        double x0, y0, x1, y1;
        SOLID3 env{ SOLID3::BODY, -p.hu, p.hu, -p.hv, p.hv, 0, 0, 0, 0 };
        solidBox( p, env, x0, y0, x1, y1 );
        refX.push_back( { x0 - 2, x1 + 2, fine } );
        refY.push_back( { y0 - 2, y1 + 2, fine } );
        refX.push_back( { x0 - 8, x1 + 8, std::max( fine * 3, std::min( h0, 0.6 ) ) } );
        refY.push_back( { y0 - 8, y1 + 8, std::max( fine * 3, std::min( h0, 0.6 ) ) } );
    }

    BUILD B;
    B.m = &m;
    B.total = total;
    // lines closer than this merge: each line runs through the whole board, so a pin's edge costs a full slice
    double xyEps = resolution == "coarse" ? 0.2 : resolution == "normal" ? 0.1 : resolution == "fine" ? 0.05 : 0.03;
    B.xs = buildLines( bx0, bx1, mustX, refX, h0, xyEps );
    B.ys = buildLines( by0, by1, mustY, refY, h0, xyEps );

    // ---- the grid in z: every copper foil a cell of its own, the dielectrics in two or more
    std::vector<double> zl;
    {
        std::vector<std::pair<double, double>> cu;   // [bottom, top] of each foil, mm (front face 0)

        for( const CU_LAYER& c : m.copper )
            cu.push_back( { -( c.z + c.t ), -c.z } );

        std::sort( cu.begin(), cu.end() );
        double zb = -total;
        zl.push_back( zb );

        for( const auto& [lo, hi] : cu )
        {
            double gap = lo - zl.back();

            if( gap > 0.005 )
            {
                int    n = std::max( 2, (int) std::ceil( gap / 0.3 ) );
                double s0 = zl.back();

                for( int s = 1; s <= n; s++ )
                    zl.push_back( s0 + gap * s / n );
            }

            if( hi - zl.back() > 0.002 )
                zl.push_back( hi );
        }

        if( zl.back() < -0.001 )
        {
            double gap = -zl.back();
            int    n = std::max( 2, (int) std::ceil( gap / 0.3 ) );
            double s0 = zl.back();

            for( int s = 1; s <= n; s++ )
                zl.push_back( s0 + gap * s / n );
        }

        zl.back() = 0;
    }

    // above the front face and below the back: every package level of the parts that make heat, then the rest
    {
        std::vector<double> up, down;
        double              topMax = 0, botMax = 0;

        for( const PART3& p : parts )
        {
            ( p.back ? botMax : topMax ) = std::max( p.back ? botMax : topMax, p.zt );

            if( !( p.watts > 0 ) )
                continue;

            for( const SOLID3& s : p.solids )
            {
                ( p.back ? down : up ).push_back( s.z0 );
                ( p.back ? down : up ).push_back( s.z1 );
            }
        }

        auto stack = [&]( std::vector<double> lv, double top ) -> std::vector<double>
        {
            lv.push_back( 0 );
            lv.push_back( top );

            // the usual standoffs, so small parts' joints show
            if( resolution != "coarse" )
            {
                for( double v : { 0.03, 0.05, 0.1 } )
                {
                    if( v < top )
                        lv.push_back( v );
                }
            }

            double near_ = resolution == "coarse" ? 0.5 : resolution == "normal" ? 0.25 : 0.15;
            double far_ = resolution == "coarse" ? 2.0 : resolution == "normal" ? 1.0 : 0.6;
            std::vector<std::array<double, 3>> ref = { { 0, 2, near_ } };
            return buildLines( 0, top, lv, ref, far_, resolution == "coarse" ? 0.04 : 0.012 );
        };

        if( topMax > 0 )
        {
            std::vector<double> a = stack( up, topMax );

            for( size_t i = 1; i < a.size(); i++ )
                zl.push_back( a[i] );
        }

        if( botMax > 0 )
        {
            std::vector<double> a = stack( down, botMax );
            std::vector<double> below;

            for( size_t i = a.size() - 1; i >= 1; i-- )
                below.push_back( -total - a[i] );

            zl.insert( zl.begin(), below.begin(), below.end() );
        }
    }

    for( size_t i = 1; i < zl.size(); i++ )
    {
        if( !( zl[i] > zl[i - 1] ) )
            throw ANALYSIS_ERROR( "Internal error: the grid's layers in z are out of order." );
    }

    B.zs = zl;
    B.nx = (int) B.xs.size() - 1;
    B.ny = (int) B.ys.size() - 1;
    B.nz = (int) B.zs.size() - 1;
    const int ncol = B.nx * B.ny;
    const size_t ncell = (size_t) ncol * B.nz;

    if( ncell > 12e6 )
        throw ANALYSIS_ERROR( "The grid would have " + std::to_string( ncell / 1000000 ) + " million cells. Pick a coarser "
                              "resolution or a larger cell." );

    FV::MODEL& fv = B.fv;

    for( double v : B.xs )
        fv.x.push_back( v * 1e-3 );

    for( double v : B.ys )
        fv.y.push_back( v * 1e-3 );

    for( double v : B.zs )
        fv.z.push_back( v * 1e-3 );

    fv.ambient = ambient;
    fv.airflow = airflow;
    fv.flowLength = std::max( 1e-3, ( flowDir == "y" ? Hh : W ) * 1e-3 );
    fv.gravity = orientation == "vertical" ? 1 : 2;
    fv.Allocate();
    B.owner.assign( ncell, -1 );

    // ---- which columns are board
    B.inBoard.assign( ncol, 0 );

    for( int j = 0; j < B.ny; j++ )
    {
        for( int i = 0; i < B.nx; i++ )
            B.inBoard[i + B.nx * j] = outline.empty() || InRings( outline, B.Xc( i ), B.Yc( j ) ) ? 1 : 0;
    }

    if( std::none_of( B.inBoard.begin(), B.inBoard.end(), []( uint8_t v ) { return v; } ) )
    {
        std::fill( B.inBoard.begin(), B.inBoard.end(), 1 );
        notes.push_back( "The Edge.Cuts outline is not closed: the whole of its extent is taken as the board." );
    }

    double area = 0, perim = 0;

    for( int j = 0; j < B.ny; j++ )
    {
        for( int i = 0; i < B.nx; i++ )
        {
            int c = i + B.nx * j;

            if( !B.inBoard[c] )
                continue;

            double dx = B.xs[i + 1] - B.xs[i], dy = B.ys[j + 1] - B.ys[j];
            area += dx * dy;

            if( i == 0 || !B.inBoard[c - 1] )
                perim += dy;

            if( i == B.nx - 1 || !B.inBoard[c + 1] )
                perim += dy;

            if( j == 0 || !B.inBoard[c - B.nx] )
                perim += dx;

            if( j == B.ny - 1 || !B.inBoard[c + B.nx] )
                perim += dx;
        }
    }

    // ---- copper: each layer's cover of each column
    B.cuK.assign( L, -1 );

    for( int li = 0; li < L; li++ )
    {
        double zc = -( m.copper[li].z + m.copper[li].t / 2 );
        B.cuK[li] = findEdge( B.zs, zc );
    }

    // cover: the copper's share of each column (for kz); coverX/Y: its share for conduction along x and y, where a
    // track running along x carries heat across only as far as it is as wide as the cell
    std::vector<std::vector<float>> cover( L, std::vector<float>( ncol, 0.f ) );
    std::vector<std::vector<float>> coverX( L ), coverY( L );
    {
        double hf = std::max( 0.04, std::sqrt( W * Hh / 1.5e6 ) );
        GRID   g;
        g.x0 = bx0;
        g.y0 = by0;
        g.h = hf;
        g.nx = std::max( 1, (int) std::ceil( W / hf ) );
        g.ny = std::max( 1, (int) std::ceil( Hh / hf ) );
        const int NX = g.nx * S, NY = g.ny * S;
        std::vector<int> colX( NX ), colY( NY );

        for( int i = 0; i < NX; i++ )
            colX[i] = findEdge( B.xs, g.x0 + ( i + 0.5 ) * hf / S );

        for( int j = 0; j < NY; j++ )
            colY[j] = findEdge( B.ys, g.y0 + ( j + 0.5 ) * hf / S );

        std::vector<int> samples( ncol, 0 );

        for( int j = 0; j < NY; j++ )
        {
            for( int i = 0; i < NX; i++ )
            {
                if( colX[i] >= 0 && colY[j] >= 0 )
                    samples[colX[i] + B.nx * colY[j]]++;
            }
        }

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

            std::vector<int> hits( ncol, 0 );

            for( int j = 0; j < NY; j++ )
            {
                if( colY[j] < 0 )
                    continue;

                size_t row = (size_t) j * NX;

                for( int i = 0; i < NX; i++ )
                {
                    if( bits[row + i] && colX[i] >= 0 )
                        hits[colX[i] + B.nx * colY[j]]++;
                }
            }

            std::vector<float>& cov = cover[li];

            for( int c = 0; c < ncol; c++ )
            {
                if( samples[c] > 0 )
                {
                    cov[c] = (float) hits[c] / samples[c];
                }
                else
                {
                    // a cell finer than the samples: the sample at its centre
                    int i = c % B.nx, j = c / B.nx;
                    int si = (int) std::floor( ( B.Xc( i ) - g.x0 ) / ( hf / S ) );
                    int sj = (int) std::floor( ( B.Yc( j ) - g.y0 ) / ( hf / S ) );

                    if( si >= 0 && sj >= 0 && si < NX && sj < NY )
                        cov[c] = bits[(size_t) sj * NX + si] ? 1.f : 0.f;
                }
            }

            auto colArea = [&]( int c ) -> double
            {
                int i = c % B.nx, j = c / B.nx;
                return ( B.xs[i + 1] - B.xs[i] ) * ( B.ys[j + 1] - B.ys[j] );
            };

            std::vector<float>& cx = coverX[li];
            std::vector<float>& cy = coverY[li];
            cx = cov;
            cy = cov;

            for( const PHYS_TRACK& t : m.tracks )
            {
                if( t.li != li )
                    continue;

                double len = t.Length();
                int    n = std::max( 1, (int) std::ceil( len / 0.05 ) );

                for( int s = 0; s < n; s++ )
                {
                    double u = ( s + 0.5 ) / n;
                    PT     pt = t.At( u );
                    int    c = B.Col( pt.x, pt.y );

                    if( c < 0 )
                        continue;

                    PT     pa = t.At( std::max( 0.0, u - 0.25 / n ) ), pb = t.At( std::min( 1.0, u + 0.25 / n ) );
                    double dx = pb.x - pa.x, dy = pb.y - pa.y, dl = std::hypot( dx, dy );
                    double ex = dl > 0 ? dx / dl : 1, ey = dl > 0 ? dy / dl : 0;
                    int    i = c % B.nx, j = c / B.nx;
                    double hx = B.xs[i + 1] - B.xs[i], hy = B.ys[j + 1] - B.ys[j];
                    double a = ( len / n ) * t.w / colArea( c );
                    cov[c] += (float) a;
                    cx[c] += (float) ( a * ( ex * ex + ey * ey * std::min( 1.0, t.w / hx ) ) );
                    cy[c] += (float) ( a * ( ey * ey + ex * ex * std::min( 1.0, t.w / hy ) ) );
                }
            }

            for( const PHYS_VIA& v : m.vias )
            {
                if( std::find( v.layers.begin(), v.layers.end(), li ) == v.layers.end() )
                    continue;

                int c = B.Col( v.x, v.y );

                if( c >= 0 )
                {
                    float a = (float) ( M_PI * v.size * v.size / 4 / colArea( c ) );
                    cov[c] += a;
                    cx[c] += a;
                    cy[c] += a;
                }
            }

            for( int c = 0; c < ncol; c++ )
            {
                cov[c] = std::min( cov[c], 1.f );
                cx[c] = std::min( cx[c], cov[c] );
                cy[c] = std::min( cy[c], cov[c] );
            }
        }
    }

    // ---- the board's cells
    for( int k = 0; k < B.nz; k++ )
    {
        double zc = B.Zc( k );

        if( zc > 0 || zc < -total )
            continue;

        int li = -1;

        for( int l = 0; l < L; l++ )
        {
            if( B.cuK[l] == k )
            {
                li = l;
                break;
            }
        }

        for( int c = 0; c < ncol; c++ )
        {
            if( !B.inBoard[c] )
                continue;

            size_t cell = B.Cell( c, k );

            if( li >= 0 )
            {
                double f = cover[li][c], fx = coverX[li][c], fy = coverY[li][c];
                fv.kx[cell] = (float) ( fx * K_CU + ( 1 - fx ) * K_DXY );
                fv.ky[cell] = (float) ( fy * K_CU + ( 1 - fy ) * K_DXY );
                fv.kz[cell] = (float) ( f * K_CU + ( 1 - f ) * K_DZ );
            }
            else
            {
                fv.kx[cell] = fv.ky[cell] = (float) K_DXY;
                fv.kz[cell] = (float) K_DZ;
            }

            fv.group[cell] = 0;
        }
    }

    // barrels: copper through the dielectric cells between the layers a via or plated hole joins
    // the barrel's copper spread over the columns its outline covers, so a cell smaller than the barrel does not
    // clip it (its wall's area is larger than such a cell)
    auto addBarrel = [&]( double x, double y, double drill, double zTop, double zBot )
    {
        const double a = M_PI * ( drill + plating ) * plating;
        const double half = ( drill + 2 * plating ) / 2;
        const double x0 = x - half, x1 = x + half, y0 = y - half, y1 = y + half;
        if( x1 < B.xs.front() || x0 > B.xs.back() || y1 < B.ys.front() || y0 > B.ys.back() )
            return;

        auto clampX = [&]( double v ) { return std::min( std::max( v, B.xs.front() ), B.xs.back() ); };
        auto clampY = [&]( double v ) { return std::min( std::max( v, B.ys.front() ), B.ys.back() ); };
        const int i0 = findEdge( B.xs, clampX( x0 ) ), i1 = findEdge( B.xs, clampX( x1 ) );
        const int j0 = findEdge( B.ys, clampY( y0 ) ), j1 = findEdge( B.ys, clampY( y1 ) );

        for( int j = j0; j <= j1; j++ )
        {
            for( int i = i0; i <= i1; i++ )
            {
                int c = i + B.nx * j;

                if( !B.inBoard[c] )
                    continue;

                double ox = std::min( x1, B.xs[i + 1] ) - std::max( x0, B.xs[i] );
                double oy = std::min( y1, B.ys[j + 1] ) - std::max( y0, B.ys[j] );

                if( ox <= 0 || oy <= 0 )
                    continue;

                double ca = ( B.xs[i + 1] - B.xs[i] ) * ( B.ys[j + 1] - B.ys[j] );
                double f = a * ( ox * oy ) / ( 4 * half * half ) / ca;

                for( int k = 0; k < B.nz; k++ )
                {
                    double zc = B.Zc( k );

                    if( zc < zBot || zc > zTop )
                        continue;

                    size_t cell = B.Cell( c, k );

                    if( fv.kz[cell] > 0 )
                    {
                        fv.kz[cell] = (float) std::min( K_CU, fv.kz[cell] + K_CU * f );
                        // the barrel's wall conducts sideways a little too
                        fv.kx[cell] = (float) std::min( K_CU, fv.kx[cell] + K_CU * f * 0.3 );
                        fv.ky[cell] = (float) std::min( K_CU, fv.ky[cell] + K_CU * f * 0.3 );
                    }
                }
            }
        }
    };

    for( const PHYS_VIA& v : m.vias )
    {
        if( v.layers.size() < 2 )
            continue;

        const CU_LAYER& a = m.copper[v.layers.front()];
        const CU_LAYER& b = m.copper[v.layers.back()];
        addBarrel( v.x, v.y, v.drill, -a.z, -( b.z + b.t ) );
    }

    for( const PHYS_PAD& p : m.pads )
    {
        if( p.thruHole && p.drill > 0 )
            addBarrel( p.x, p.y, p.drill, 0, -total );
    }

    // ---- surface groups: 0 board, 1 trapped air (no loss), 2 + i part i
    {
        FV::SURFACE_GROUP gb;
        gb.name = "board";
        gb.emissivity = EMIS_BOARD;
        gb.seriesR = MASK_R;

        if( fv.gravity == 2 )
        {
            gb.length = std::max( 1e-3, area / std::max( perim, 1e-6 ) * 1e-3 );
            gb.height = std::max( 1e-3, total * 1e-3 );
        }
        else
        {
            gb.length = std::max( 1e-3, total * 1e-3 );
            gb.height = std::max( 1e-3, Hh * 1e-3 );
        }

        FV::SURFACE_GROUP ga;
        ga.name = "trapped air";
        ga.adiabatic = true;
        fv.groups = { gb, ga };

        for( const PART3& p : parts )
        {
            FV::SURFACE_GROUP g;
            g.name = p.ref;
            g.emissivity = EMIS_BODY;
            double a = 4 * p.hu * p.hv, per = 4 * ( p.hu + p.hv );

            if( fv.gravity == 2 )
            {
                g.length = std::max( 1e-3, a / per * 1e-3 );
                g.height = std::max( 1e-3, ( p.zt - p.zb ) * 1e-3 );
            }
            else
            {
                g.length = std::max( 1e-3, ( p.zt - p.zb ) * 1e-3 );
                g.height = std::max( 1e-3, 2 * p.hv * 1e-3 );
            }

            fv.groups.push_back( g );
        }
    }

    // ---- the parts' cells, cell by cell (the later solid of a part wins: air, body, frame, joint, lead, die)
    std::vector<std::vector<std::pair<size_t, double>>> dieCells( parts.size() );

    for( size_t pi = 0; pi < parts.size(); pi++ )
    {
        PART3&  p = parts[pi];
        std::vector<SOLID3> order = p.solids;
        std::stable_sort( order.begin(), order.end(), []( const SOLID3& a, const SOLID3& b ) { return a.role < b.role; } );

        for( const SOLID3& s : order )
        {
            double x0, y0, x1, y1;
            solidBox( p, s, x0, y0, x1, y1 );
            double za = p.back ? -total - s.z1 : s.z0, zb = p.back ? -total - s.z0 : s.z1;
            int    i0 = std::max( 0, findEdge( B.xs, std::max( x0, bx0 ) ) ), i1 = findEdge( B.xs, std::min( x1, bx1 ) );
            int    j0 = std::max( 0, findEdge( B.ys, std::max( y0, by0 ) ) ), j1 = findEdge( B.ys, std::min( y1, by1 ) );

            if( i1 < 0 || j1 < 0 )
                continue;

            for( int k = 0; k < B.nz; k++ )
            {
                double zc = B.Zc( k );

                if( zc < za || zc > zb || ( zc <= 0 && zc >= -total ) )
                    continue;

                for( int j = j0; j <= j1; j++ )
                {
                    for( int i = i0; i <= i1; i++ )
                    {
                        double u = p.U( B.Xc( i ), B.Yc( j ) ), v = p.V( B.Xc( i ), B.Yc( j ) );

                        if( u < s.u0 || u > s.u1 || v < s.v0 || v > s.v1 )
                            continue;

                        size_t cell = B.Cell( i + B.nx * j, k );

                        // another part's solid already here: keep it (overlapping courtyards)
                        if( B.owner[cell] >= 0 && B.owner[cell] != (int) pi )
                            continue;

                        // never over open air off the board edge below the part (a part overhanging the edge is fine)
                        double kxy = s.kxy, kz = s.kz;

                        // a rotated part's axes do not follow the grid: its body conducts the mean both ways
                        if( p.rotated )
                            kxy = kz = std::sqrt( kxy * kz );

                        fv.kx[cell] = fv.ky[cell] = (float) kxy;
                        fv.kz[cell] = (float) kz;
                        fv.group[cell] = s.role == SOLID3::AIR ? 1 : (int16_t) ( 2 + pi );
                        B.owner[cell] = (int) pi;
                    }
                }
            }
        }

        // the heated cells: the die's (the last painted), by volume
        double dz0 = INFINITY, dz1 = -INFINITY;

        for( const SOLID3& s : p.solids )
        {
            if( s.role != SOLID3::DIE )
                continue;

            double x0, y0, x1, y1;
            solidBox( p, s, x0, y0, x1, y1 );
            double za = p.back ? -total - s.z1 : s.z0, zb = p.back ? -total - s.z0 : s.z1;
            dz0 = std::min( dz0, za );
            dz1 = std::max( dz1, zb );

            for( int k = 0; k < B.nz; k++ )
            {
                double zc = B.Zc( k );

                if( zc < za || zc > zb )
                    continue;

                for( int j = 0; j < B.ny; j++ )
                {
                    if( B.Yc( j ) < y0 || B.Yc( j ) > y1 )
                        continue;

                    for( int i = 0; i < B.nx; i++ )
                    {
                        if( B.Xc( i ) < x0 || B.Xc( i ) > x1 )
                            continue;

                        double u = p.U( B.Xc( i ), B.Yc( j ) ), v = p.V( B.Xc( i ), B.Yc( j ) );

                        if( u < s.u0 || u > s.u1 || v < s.v0 || v > s.v1 )
                            continue;

                        size_t cell = B.Cell( i + B.nx * j, k );

                        if( B.owner[cell] != (int) pi || !( fv.kx[cell] > 0 ) )
                            continue;

                        double vol = ( B.xs[i + 1] - B.xs[i] ) * ( B.ys[j + 1] - B.ys[j] ) * ( B.zs[k + 1] - B.zs[k] );
                        dieCells[pi].push_back( { cell, vol } );
                    }
                }
            }
        }

        // a die too small for the grid: the part's cell nearest its centre, at the die's height or its body's
        if( dieCells[pi].empty() )
        {
            int c = B.Col( p.cx, p.cy );

            if( c >= 0 )
            {
                double zt = std::isfinite( dz0 ) ? ( dz0 + dz1 ) / 2 : ( p.back ? -total - ( p.zb + p.zt ) / 2 : ( p.zb + p.zt ) / 2 );
                int    k = findEdge( B.zs, zt );

                for( int dk = 0; k >= 0 && dk < B.nz; dk++ )
                {
                    for( int kk : { k + dk, k - dk } )
                    {
                        if( kk < 0 || kk >= B.nz || !dieCells[pi].empty() )
                            continue;

                        size_t cell = B.Cell( c, kk );

                        if( fv.kx[cell] > 0 && ( B.owner[cell] == (int) pi || B.owner[cell] < 0 ) )
                            dieCells[pi].push_back( { cell, 1.0 } );
                    }

                    if( !dieCells[pi].empty() )
                        break;
                }
            }
        }

        double tot = 0;

        for( const auto& e : dieCells[pi] )
            tot += e.second;

        for( const auto& e : dieCells[pi] )
            p.heat.push_back( { (int) e.first, e.second / tot } );

        if( p.heat.empty() && p.watts > 0 )
            notes.push_back( p.ref + " could not be placed on the grid; its heat is left out." );
    }

    // the cells of each part's top face (case) and of the board under it
    for( size_t pi = 0; pi < parts.size(); pi++ )
    {
        PART3& p = parts[pi];
        int    kFace = p.back ? findEdge( B.zs, -total + 1e-6 ) : findEdge( B.zs, -1e-6 );
        int    side = p.back ? (int) m.copper.size() - 1 : 0;
        int    kCu = B.cuK[side] >= 0 ? B.cuK[side] : kFace;

        for( int j = 0; j < B.ny; j++ )
        {
            for( int i = 0; i < B.nx; i++ )
            {
                double u = p.U( B.Xc( i ), B.Yc( j ) ), v = p.V( B.Xc( i ), B.Yc( j ) );
                int    c = i + B.nx * j;

                if( u < -p.hu || u > p.hu || v < -p.hv || v > p.hv )
                {
                    // the ring 1 mm out (0.7 to 1.3 mm off the body's outline)
                    double out = std::max( std::fabs( u ) - p.hu, std::fabs( v ) - p.hv );

                    if( out >= 0.7 && out <= 1.3 && kCu >= 0 && fv.kx[B.Cell( c, kCu )] > 0 )
                        p.ringCells.push_back( (int) B.Cell( c, kCu ) );

                    continue;
                }

                if( kCu >= 0 && fv.kx[B.Cell( c, kCu )] > 0 )
                    p.boardCells.push_back( (int) B.Cell( c, kCu ) );

                // the outermost cell of the part in this column whose outer neighbour is empty
                if( p.back )
                {
                    for( int k = 0; k < B.nz; k++ )
                    {
                        size_t cell = B.Cell( c, k );

                        if( B.owner[cell] == (int) pi && fv.group[cell] >= 2 )
                        {
                            p.topCells.push_back( (int) cell );
                            break;
                        }
                    }
                }
                else
                {
                    for( int k = B.nz - 1; k >= 0; k-- )
                    {
                        size_t cell = B.Cell( c, k );

                        if( B.owner[cell] == (int) pi && fv.group[cell] >= 2 )
                        {
                            p.topCells.push_back( (int) cell );
                            break;
                        }
                    }
                }
            }
        }
    }

    // ---- boundary conditions in place of the air: heatsinks, a cold plate, clamps, insulated faces
    json sinksOut = json::array();
    std::vector<std::string> linkName;

    auto exposedDir = [&]( size_t cell, int dir ) -> bool
    {
        int i = (int) ( cell % B.nx ), j = (int) ( ( cell / B.nx ) % B.ny ), k = (int) ( cell / ( (size_t) B.nx * B.ny ) );
        int t[3] = { i, j, k };
        int n[3] = { B.nx, B.ny, B.nz };
        int axis = dir / 2;
        t[axis] += dir % 2 ? 1 : -1;

        if( t[axis] < 0 || t[axis] >= n[axis] )
            return true;

        return !( fv.kx[B.Cell( t[0] + B.nx * t[1], t[2] )] > 0 );
    };

    auto faceArea = [&]( size_t cell, int dir ) -> double
    {
        int    i = (int) ( cell % B.nx ), j = (int) ( ( cell / B.nx ) % B.ny ), k = (int) ( cell / ( (size_t) B.nx * B.ny ) );
        double w[3] = { B.xs[i + 1] - B.xs[i], B.ys[j + 1] - B.ys[j], B.zs[k + 1] - B.zs[k] };
        int    axis = dir / 2;
        return w[( axis + 1 ) % 3] * w[( axis + 2 ) % 3] * 1e-6;
    };

    if( r.contains( "heatsinks" ) && r["heatsinks"].is_array() )
    {
        for( const json& hs : r["heatsinks"] )
        {
            std::string ref = hs.value( "ref", std::string() );
            auto        pit = std::find_if( parts.begin(), parts.end(), [&]( const PART3& p ) { return p.ref == ref; } );

            if( pit == parts.end() )
                throw ANALYSIS_ERROR( "There is no part " + ref + " to put a heatsink on." );

            double rsa = num( hs, "r_sa", num( hs, "rth", -1 ) );
            double rtim = num( hs, "r_tim", 0.5 );

            if( !( rsa > 0 ) )
                throw ANALYSIS_ERROR( "Give the heatsink on " + ref + " its resistance to the air, r_sa in K/W." );

            int    dir = pit->back ? FV::ZN : FV::ZP;
            double aTot = 0;

            for( int c : pit->topCells )
            {
                if( exposedDir( c, dir ) )
                    aTot += faceArea( c, dir );
            }

            if( !( aTot > 0 ) )
                throw ANALYSIS_ERROR( ref + " has no top face for a heatsink." );

            double gTot = 1.0 / ( rsa + rtim );
            int    tag = (int) linkName.size();
            linkName.push_back( "heatsink " + ref );

            for( int c : pit->topCells )
            {
                if( exposedDir( c, dir ) )
                    fv.links.push_back( { c, dir, gTot * faceArea( c, dir ) / aTot, ambient, tag } );
            }

            pit->sink = true;
        }
    }

    auto boardFacesIn = [&]( const std::string& side, const std::function<bool( double, double )>& inside, double hC,
                             double temp, const std::string& name )
    {
        int tag = (int) linkName.size();
        linkName.push_back( name );
        int dir = side == "top" ? FV::ZP : FV::ZN;
        int k = side == "top" ? findEdge( B.zs, -1e-6 ) : findEdge( B.zs, -total + 1e-6 );
        int n = 0;

        for( int j = 0; j < B.ny; j++ )
        {
            for( int i = 0; i < B.nx; i++ )
            {
                int c = i + B.nx * j;

                if( !B.inBoard[c] || !inside( B.Xc( i ), B.Yc( j ) ) )
                    continue;

                size_t cell = B.Cell( c, k );

                if( fv.kx[cell] > 0 && exposedDir( cell, dir ) )
                {
                    fv.links.push_back( { (int) cell, dir, hC * faceArea( cell, dir ), temp, tag } );
                    n++;
                }
            }
        }

        return n;
    };

    if( r.contains( "cold_plate" ) && r["cold_plate"].is_object() )
    {
        const json& cp = r["cold_plate"];
        std::string side = cp.value( "side", std::string( "bottom" ) );
        double      temp = num( cp, "temp_c", ambient );
        double      hC = num( cp, "h_contact", 2000 );
        double      x0 = num( cp, "x0", -INFINITY ), y0 = num( cp, "y0", -INFINITY ), x1 = num( cp, "x1", INFINITY ),
               y1 = num( cp, "y1", INFINITY );

        int n = boardFacesIn( side, [&]( double x, double y ) { return x >= x0 && x <= x1 && y >= y0 && y <= y1; }, hC,
                              temp, "cold plate" );

        if( !n )
            throw ANALYSIS_ERROR( "The cold plate touches no free face of the board on its " + side + "." );
    }

    if( r.contains( "clamps" ) && r["clamps"].is_array() )
    {
        int idx = 0;

        for( const json& cl : r["clamps"] )
        {
            double x = num( cl, "x", NAN ), y = num( cl, "y", NAN ), rad = num( cl, "r", 2.5 );
            double temp = num( cl, "temp_c", ambient ), hC = num( cl, "h_contact", 5000 );
            std::string side = cl.value( "side", std::string( "bottom" ) );

            if( !std::isfinite( x ) || !std::isfinite( y ) )
                throw ANALYSIS_ERROR( "A clamp needs its x and y in mm." );

            int n = boardFacesIn( side, [&]( double px, double py ) { return std::hypot( px - x, py - y ) <= rad; }, hC,
                                  temp, "clamp " + std::to_string( ++idx ) );

            if( !n )
                notes.push_back( "Clamp " + std::to_string( idx ) + " touches no free face of the board." );
        }
    }

    if( insulate.count( "bottom" ) || insulate.count( "top" ) || insulate.count( "edges" ) )
    {
        // an insulated face: a group of its own that loses nothing
        FV::SURFACE_GROUP gi;
        gi.name = "insulated";
        gi.adiabatic = true;
        fv.groups.push_back( gi );
        int16_t gIns = (int16_t) ( fv.groups.size() - 1 );

        // only the board's outermost cells on that side
        int kTop = findEdge( B.zs, -1e-6 ), kBot = findEdge( B.zs, -total + 1e-6 );

        for( int c = 0; c < ncol; c++ )
        {
            if( !B.inBoard[c] )
                continue;

            if( insulate.count( "top" ) && exposedDir( B.Cell( c, kTop ), FV::ZP ) )
                fv.group[B.Cell( c, kTop )] = gIns;

            if( insulate.count( "bottom" ) && exposedDir( B.Cell( c, kBot ), FV::ZN ) )
                fv.group[B.Cell( c, kBot )] = gIns;
        }

        if( insulate.count( "edges" ) )
            notes.push_back( "The board's edges stay cooled: insulate \"edges\" applies only where it is the only "
                             "exposed face." );
    }

    // ---- heat
    std::vector<double> qParts( ncell, 0.0 ), qCopper( ncell, 0.0 );
    double              partsW = 0, copperW = 0, extraW = 0;

    for( const PART3& p : parts )
    {
        if( !( p.watts > 0 ) )
            continue;

        for( const auto& [c, w] : p.heat )
            qParts[c] += p.watts * w;

        if( !p.heat.empty() )
            partsW += p.watts;
    }

    if( anyExtra )
    {
        for( const json& s : *extraIt )
        {
            double w = num( s, "watts", 0 );
            std::string layer = s.value( "layer", std::string( "F.Cu" ) );
            int    li = m.LayerIndex( layer );
            double x0 = num( s, "x0", NAN ), y0 = num( s, "y0", NAN ), x1 = num( s, "x1", NAN ), y1 = num( s, "y1", NAN );

            if( li < 0 || !( w > 0 ) || !std::isfinite( x0 + y0 + x1 + y1 ) )
                throw ANALYSIS_ERROR( "A heat source needs watts, a copper layer and x0, y0, x1, y1 in mm." );

            std::vector<std::pair<size_t, double>> cells;
            double                                 tot = 0;

            for( int j = 0; j < B.ny; j++ )
            {
                for( int i = 0; i < B.nx; i++ )
                {
                    double ox = std::min( B.xs[i + 1], std::max( x0, x1 ) ) - std::max( B.xs[i], std::min( x0, x1 ) );
                    double oy = std::min( B.ys[j + 1], std::max( y0, y1 ) ) - std::max( B.ys[j], std::min( y0, y1 ) );

                    if( ox <= 0 || oy <= 0 || B.cuK[li] < 0 )
                        continue;

                    size_t cell = B.Cell( i + B.nx * j, B.cuK[li] );

                    if( fv.kx[cell] > 0 )
                    {
                        cells.push_back( { cell, ox * oy } );
                        tot += ox * oy;
                    }
                }
            }

            if( !( tot > 0 ) )
                throw ANALYSIS_ERROR( "A heat source on " + layer + " is off the board." );

            for( const auto& [c, a] : cells )
                qParts[c] += w * a / tot;

            extraW += w;
        }
    }

    auto copperHeat = [&]()
    {
        std::fill( qCopper.begin(), qCopper.end(), 0.0 );
        copperW = 0;

        auto put = [&]( int li, double x, double y, double w )
        {
            if( li < 0 || li >= L || B.cuK[li] < 0 || !( w > 0 ) )
                return;

            int c = B.Col( x, y );

            if( c < 0 )
                return;

            size_t cell = B.Cell( c, B.cuK[li] );

            if( fv.kx[cell] > 0 )
            {
                qCopper[cell] += w;
                copperW += w;
            }
        };

        for( const auto& ir : irs )
        {
            if( !ir )
                continue;

            for( const LAYER_MAP& mpp : ir->heat )
            {
                int li = m.LayerIndex( mpp.layer );

                for( size_t c2 = 0; c2 < mpp.v.size(); c2++ )
                    put( li, mpp.x0 + ( c2 % mpp.nx + 0.5 ) * mpp.h, mpp.y0 + ( c2 / mpp.nx + 0.5 ) * mpp.h, mpp.v[c2] );
            }

            for( const IR_HEAT_POINT& hp : ir->heatPoints )
                put( hp.li, hp.x, hp.y, hp.w );

            for( const IR_SEGMENT& sg : ir->segments )
            {
                if( !( sg.p > 0 ) )
                    continue;

                double len = std::hypot( sg.x2 - sg.x1, sg.y2 - sg.y1 );
                int    n = std::max( 1, (int) std::ceil( len / 0.1 ) );

                for( int s = 0; s < n; s++ )
                {
                    double u = ( s + 0.5 ) / n;
                    put( sg.li, sg.x1 + ( sg.x2 - sg.x1 ) * u, sg.y1 + ( sg.y2 - sg.y1 ) * u, sg.p / n );
                }
            }
        }
    };

    copperHeat();

    auto setQ = [&]( double scale )
    {
        for( size_t c = 0; c < ncell; c++ )
            fv.q[c] = qParts[c] * scale + qCopper[c];
    };

    setQ( 1 );

    // ---- solve (and again with the rails' copper at its own temperature)
    FV::SOLVE_OPTIONS so;

    std::unique_ptr<FV::SOLVER> solver = std::make_unique<FV::SOLVER>( fv );
    FV::RESULT                 res = solver->Solve( so );

    int                        railPasses = 1;
    const bool                 couple = r.value( "couple", true );

    auto tempAt = [&]( const FV::RESULT& rr ) -> std::function<double( int, double, double )>
    {
        return [&B, &rr, L, ambient]( int li, double x, double y ) -> double
        {
            if( li < 0 || li >= L || B.cuK[li] < 0 )
                return ambient;

            int c = B.Col( x, y );
            return c < 0 ? ambient : rr.t[B.Cell( c, B.cuK[li] )];
        };
    };

    const bool anyRail = std::any_of( irs.begin(), irs.end(), []( const auto& ir ) { return ir != nullptr; } );

    if( anyRail && couple )
    {
        for( int pass = 0; pass < 4; pass++ )
        {
            double before = copperW;
            runRails( tempAt( res ) );
            copperHeat();
            setQ( 1 );
            solver = std::make_unique<FV::SOLVER>( fv );
            res = solver->Solve( so );
            railPasses++;

            if( std::fabs( copperW - before ) <= 0.005 * std::max( 1e-6, before ) )
                break;
        }
    }

    for( const auto& ir : irs )
    {
        if( !ir )
            continue;

const IR_LOAD* wl = ir->Worst();
        railOut.push_back( { { "net", Bare( ir->net ) }, { "current_a", ir->current },
                             { "drop_mv", wl && std::isfinite( wl->dropMv ) ? json( r2( wl->dropMv ) ) : json( nullptr ) },
                             { "drop_pct", wl && std::isfinite( wl->dropPct ) ? json( r2( wl->dropPct ) ) : json( nullptr ) },
                             { "power_mw", r2( ir->powerMw ) }, { "ok", ir->ok } } );
    }

    if( !res.settled )
        notes.push_back( "The air's coefficients had not settled after " + std::to_string( res.outer ) + " rounds." );

    // ---- per part
    auto meanT = [&]( const std::vector<std::pair<int, double>>& cells, const std::vector<double>& t ) -> double
    {
        double s = 0, w = 0;

        for( const auto& [c, f] : cells )
        {
            s += t[c] * f;
            w += f;
        }

        return w > 0 ? s / w : NAN;
    };

    auto meanCells = [&]( const std::vector<int>& cells, const std::vector<double>& t ) -> double
    {
        double s = 0;

        for( int c : cells )
            s += t[c];

        return cells.empty() ? NAN : s / cells.size();
    };

    // the heat each part's own faces give the air, per unit rise field
    const auto& exposed = solver->Exposed();

    auto partAirW = [&]( const std::vector<double>& rise, std::vector<double>& out )
    {
        out.assign( parts.size(), 0.0 );

        for( const auto& e : exposed )
        {
            int g = fv.group[e.cell] - 2;

            if( g < 0 || g >= (int) parts.size() )
                continue;

            double gc = 1.0 / ( e.halfR + 1.0 / ( e.h * e.area ) );
            out[g] += gc * rise[e.cell];
        }
    };

    std::vector<size_t> hot;

    for( size_t i = 0; i < parts.size(); i++ )
    {
        if( parts[i].watts > 0 && !parts[i].heat.empty() )
            hot.push_back( i );
    }

    std::sort( hot.begin(), hot.end(), [&]( size_t a, size_t b ) { return parts[a].watts > parts[b].watts; } );

    // single-source responses: the thermal resistances and the coupling
    std::vector<size_t>              coupled( hot.begin(), hot.begin() + std::min( hot.size(), (size_t) std::max( 0, maxCoupling ) ) );
    std::vector<std::vector<double>> M( coupled.size(), std::vector<double>( coupled.size(), 0.0 ) );
    std::map<size_t, json>           theta;

    if( wantCoupling )
    {
        for( size_t s = 0; s < coupled.size(); s++ )
        {
            const PART3& src = parts[coupled[s]];
            std::vector<double> q( ncell, 0.0 );

            for( const auto& [c, w] : src.heat )
                q[c] += w;

            std::vector<double> rise = solver->Response( q, so );

            for( size_t t = 0; t < coupled.size(); t++ )
                M[t][s] = meanT( parts[coupled[t]].heat, rise );

            double tj = M[s][s];
            double tc = meanCells( src.topCells, rise );
            double tb = meanCells( src.boardCells, rise );
            double tr = src.ringCells.empty() ? tb : meanCells( src.ringCells, rise );
            std::vector<double> airW;
            partAirW( rise, airW );
            double viaBody = std::min( 1.0, std::max( 0.0, airW[coupled[s]] ) );
            theta[coupled[s]] = { { "theta_ja", r2( tj ) },
                                  { "psi_jt", std::isfinite( tc ) ? json( r2( tj - tc ) ) : json( nullptr ) },
                                  { "psi_jb", std::isfinite( tr ) ? json( r2( tj - tr ) ) : json( nullptr ) },
                                  { "psi_ba", std::isfinite( tb ) ? json( r2( tb ) ) : json( nullptr ) },
                                  { "to_air_from_body_pct", r2( viaBody * 100 ) },
                                  { "to_board_pct", r2( ( 1 - viaBody ) * 100 ) } };
        }
    }

    // limits
    for( PART3& p : parts )
    {
        const PHYS_FP& f = m.footprints[p.fp];

        if( limits.count( p.ref ) )
        {
            p.limit = limits[p.ref];
            p.limitFrom = "given";
        }
        else
        {
            std::string lf = f.Field( TMAX_F );
            double      v = lf.empty() ? NAN : ParseMaxTemp( lf );

            if( std::isfinite( v ) )
            {
                p.limit = v;
                p.limitFrom = "field";
            }
            else
            {
                // an electrolytic's life halves every 10 K: 85 C; everything else's junction or body 125 C
                p.limit = reSearch( f.lib, R"(CP_Elec|Elec|Electrolytic)" ) ? 85 : 125;
            }
        }
    }

    // ---- the answer
    json partsOut = json::array();
    double maxJ = -INFINITY;
    std::string maxRef;
    bool anyOver = false, anyDefault = false;

    for( size_t i = 0; i < parts.size(); i++ )
    {
        const PART3& p = parts[i];

        if( !( p.watts > 0 ) && p.topCells.empty() )
            continue;

        double tj = p.heat.empty() ? NAN : meanT( p.heat, res.t );
        double tjMax = -INFINITY;

        for( const auto& [c, w] : p.heat )
            tjMax = std::max( tjMax, res.t[c] );

        double tc = meanCells( p.topCells, res.t );
        double tb = meanCells( p.boardCells, res.t );
        double hotT = p.watts > 0 ? tjMax : std::max( tc, tb );

        if( !( p.watts > 0 ) && !( hotT > ambient + 0.5 ) )
            continue;

        bool over = hotT > p.limit;
        anyOver |= over;
        anyDefault |= p.limitFrom == "default";

        if( hotT > maxJ )
        {
            maxJ = hotT;
            maxRef = p.ref;
        }

        json j = { { "ref", p.ref }, { "value", p.value }, { "package", p.cls }, { "watts", r3( p.watts ) },
                   { "power_from", p.powerFrom }, { "height_mm", r3( p.zt ) }, { "height_from", p.heightFrom },
                   { "case_c", std::isfinite( tc ) ? json( r2( tc ) ) : json( nullptr ) },
                   { "board_c", std::isfinite( tb ) ? json( r2( tb ) ) : json( nullptr ) },
                   { "limit_c", p.limit }, { "limit_from", p.limitFrom }, { "margin_c", r2( p.limit - hotT ) },
                   { "over", over }, { "at", json::array( { r3( p.cx ), r3( p.cy ) } ) }, { "back", p.back } };

        if( p.watts > 0 )
        {
            j["junction_c"] = r2( tjMax );
            j["junction_mean_c"] = r2( tj );
        }

        if( theta.count( i ) )
            j["thermal"] = theta[i];

        if( p.sink )
            j["heatsink"] = true;

        partsOut.push_back( j );

        if( over )
        {
            std::string what = p.watts > 0 ? "junction " + Num( r2( tjMax ) ) + " C" : "body " + Num( r2( hotT ) ) + " C";
            finding( "part.over", "error",
                     p.ref + ": " + what + ", over its " + Num( p.limit ) + " C limit. Spread its heat: a pour and "
                             "thermal vias under it, a heatsink, airflow, or less power.",
                     p.cx, p.cy );
        }
        else if( p.watts > 0 && p.limit - hotT < 10 )
        {
            finding( "part.margin", "warning",
                     p.ref + ": junction " + Num( r2( tjMax ) ) + " C, within " + Num( r2( p.limit - hotT ) ) + " K of its "
                             + Num( p.limit ) + " C limit.",
                     p.cx, p.cy );
        }
    }

    std::sort( partsOut.begin(), partsOut.end(),
               []( const json& a, const json& b )
               {
                   double ta = a.contains( "junction_c" ) ? a["junction_c"].get<double>() : a["case_c"].is_number() ? a["case_c"].get<double>() : 0;
                   double tb = b.contains( "junction_c" ) ? b["junction_c"].get<double>() : b["case_c"].is_number() ? b["case_c"].get<double>() : 0;
                   return ta > tb;
               } );

    if( anyDefault )
        assumed.push_back( "the parts' limits where no Max Temp field or limit is given: 85 C for an electrolytic "
                           "capacitor, 125 C for any other junction or body" );

    // board copper: the hottest cell of each layer
    double boardMaxC = -INFINITY, bmx = 0, bmy = 0;
    std::string boardMaxLayer;

    for( int li = 0; li < L; li++ )
    {
        if( B.cuK[li] < 0 )
            continue;

        for( int c = 0; c < ncol; c++ )
        {
            size_t cell = B.Cell( c, B.cuK[li] );

            if( fv.kx[cell] > 0 && res.t[cell] > boardMaxC )
            {
                boardMaxC = res.t[cell];
                bmx = B.Xc( c % B.nx );
                bmy = B.Yc( c / B.nx );
                boardMaxLayer = m.copper[li].name;
            }
        }
    }

    if( boardMaxC >= 130 )
        finding( "board.max", "error",
                 "The board reaches " + Num( r2( boardMaxC ) ) + " C on " + boardMaxLayer + ": FR-4 softens near its Tg.", bmx, bmy );
    else if( boardMaxC > boardMax )
        finding( "board.max", "warning",
                 "The board reaches " + Num( r2( boardMaxC ) ) + " C on " + boardMaxLayer + ", over " + Num( boardMax ) + " C.", bmx, bmy );

    double inW = res.inW, outW = res.toAirW + res.toLinksW;

    if( inW > 0 && std::fabs( inW - outW ) > 0.01 * inW )
        notes.push_back( "The energy balance is off by " + Num( r2( 100 * ( outW - inW ) / inW ) ) + " %: pick a finer resolution." );

    json airGroups = json::array();
    double boardAirW = 0, bodyAirW = 0;

    for( size_t g = 0; g < res.groups.size(); g++ )
    {
        if( g == 0 )
            boardAirW += res.groups[g].convW + res.groups[g].radW;
        else if( g >= 2 && g < 2 + parts.size() )
            bodyAirW += res.groups[g].convW + res.groups[g].radW;
    }

    double convW = 0, radW = 0;

    for( const FV::GROUP_FLOW& gf : res.groups )
    {
        convW += gf.convW;
        radW += gf.radW;
    }

    json sinks = json::array();
    std::map<int, double> byTag;

    for( size_t l = 0; l < fv.links.size(); l++ )
        byTag[fv.links[l].tag] += res.linkW[l];

    for( const auto& [tag, w] : byTag )
        sinks.push_back( { { "name", tag >= 0 ? linkName[tag] : std::string( "link" ) }, { "w", r3( w ) } } );

    // coupling matrix
    json coupling = json::object();

    if( wantCoupling && !coupled.empty() )
    {
        json refs = json::array(), mat = json::array(), offs = json::array();

        for( size_t a = 0; a < coupled.size(); a++ )
        {
            refs.push_back( parts[coupled[a]].ref );
            json row = json::array();
            double pred = 0;

            for( size_t b = 0; b < coupled.size(); b++ )
            {
                row.push_back( r3( M[a][b] ) );
                pred += M[a][b] * parts[coupled[b]].watts;
            }

            mat.push_back( row );
            // what the linear model leaves to the rest (the ambient, the rails' copper, the links, the air's
            // nonlinearity): T = offset + M P
            offs.push_back( r2( meanT( parts[coupled[a]].heat, res.t ) - pred ) );
        }

        coupling = { { "refs", refs }, { "k_per_w", mat }, { "offset_c", offs },
                     { "note", "T_junction(mean) = offset_c + sum(k_per_w[i][j] * W_j), with the air's coefficients "
                               "frozen at this answer's temperatures" } };
    }

    // maps: every copper layer and both surfaces, resampled to a uniform grid
    json mapsOut = json::array();

    if( wantMaps )
    {
        double hm = std::max( 0.1, std::sqrt( W * Hh / 60000 ) );
        int    mx = std::max( 1, (int) std::ceil( W / hm ) ), my = std::max( 1, (int) std::ceil( Hh / hm ) );

        auto sample = [&]( const std::string& name, const std::function<double( int col )>& fn )
        {
            LAYER_MAP lm;
            lm.layer = name;
            lm.x0 = bx0;
            lm.y0 = by0;
            lm.h = hm;
            lm.nx = mx;
            lm.ny = my;
            lm.v.assign( (size_t) mx * my, NAN );

            for( int j = 0; j < my; j++ )
            {
                for( int i = 0; i < mx; i++ )
                {
                    int c = B.Col( bx0 + ( i + 0.5 ) * hm, by0 + ( j + 0.5 ) * hm );

                    if( c >= 0 )
                        lm.v[(size_t) j * mx + i] = (float) fn( c );
                }
            }

            mapsOut.push_back( mapJson( lm ) );
        };

        for( int li = 0; li < L; li++ )
        {
            if( B.cuK[li] < 0 )
                continue;

            int k = B.cuK[li];
            sample( m.copper[li].name,
                    [&]( int c ) { return fv.kx[B.Cell( c, k )] > 0 ? res.t[B.Cell( c, k )] : NAN; } );
        }

        sample( "Top surface",
                [&]( int c )
                {
                    for( int k = B.nz - 1; k >= 0; k-- )
                    {
                        size_t cell = B.Cell( c, k );

                        if( fv.kx[cell] > 0 && fv.group[cell] != 1 )
                            return res.t[cell];
                    }

                    return (double) NAN;
                } );

        sample( "Bottom surface",
                [&]( int c )
                {
                    for( int k = 0; k < B.nz; k++ )
                    {
                        size_t cell = B.Cell( c, k );

                        if( fv.kx[cell] > 0 && fv.group[cell] != 1 )
                            return res.t[cell];
                    }

                    return (double) NAN;
                } );
    }

    // 3D view: each part's body with its faces' temperatures
    json view = json::array();

    if( r.value( "view", false ) )
    {
        for( size_t i = 0; i < parts.size(); i++ )
        {
            const PART3& p = parts[i];
            double tTop = meanCells( p.topCells, res.t );
            double tMax = -INFINITY;

            for( size_t c = 0; c < ncell; c++ )
            {
                if( B.owner[c] == (int) i && fv.group[c] >= 2 )
                    tMax = std::max( tMax, res.t[c] );
            }

            if( !std::isfinite( tTop ) )
                continue;

            view.push_back( { { "ref", p.ref }, { "c", json::array( { r3( p.cx ), r3( p.cy ) } ) },
                              { "u", json::array( { r3( p.ux ), r3( p.uy ) } ) }, { "hu", r3( p.hu ) }, { "hv", r3( p.hv ) },
                              { "z0", r3( p.zb ) }, { "z1", r3( p.zt ) }, { "back", p.back }, { "top_c", r2( tTop ) },
                              { "max_c", r2( tMax ) } } );
        }
    }

    // a section through the grid: the temperatures of an x or y plane, z by the other axis
    json section;

    if( r.contains( "section" ) && r["section"].is_object() )
    {
        const json& s = r["section"];
        std::string axis = s.value( "axis", std::string( "x" ) );
        double      at = num( s, "at", NAN );

        if( !std::isfinite( at ) )
            throw ANALYSIS_ERROR( "A section needs \"at\", in mm." );

        int idx = axis == "y" ? findEdge( B.ys, at ) : findEdge( B.xs, at );

        if( idx < 0 )
            throw ANALYSIS_ERROR( "The section at " + Num( at ) + " mm is off the board." );

        const std::vector<double>& e = axis == "y" ? B.xs : B.ys;
        json v = json::array();

        for( int k = 0; k < B.nz; k++ )
        {
            json row = json::array();

            for( int a = 0; a + 1 < (int) e.size(); a++ )
            {
                size_t cell = axis == "y" ? B.Cell( a + B.nx * idx, k ) : B.Cell( idx + B.nx * a, k );
                row.push_back( fv.kx[cell] > 0 ? json( r2( res.t[cell] ) ) : json( nullptr ) );
            }

            v.push_back( row );
        }

        section = { { "axis", axis }, { "at", at }, { "along", e }, { "z", B.zs }, { "c", v } };
    }

    // a profile along a line on a layer or a surface
    json profile;

    if( r.contains( "profile" ) && r["profile"].is_object() )
    {
        const json& pr = r["profile"];
        double x0 = num( pr, "x0", NAN ), y0 = num( pr, "y0", NAN ), x1 = num( pr, "x1", NAN ), y1 = num( pr, "y1", NAN );
        std::string layer = pr.value( "layer", std::string( "F.Cu" ) );
        int li = m.LayerIndex( layer );

        if( !std::isfinite( x0 + y0 + x1 + y1 ) || li < 0 || B.cuK[li] < 0 )
            throw ANALYSIS_ERROR( "A profile needs x0, y0, x1, y1 in mm and a copper layer." );

        json pts = json::array();
        int  n = 200;

        for( int s = 0; s <= n; s++ )
        {
            double x = x0 + ( x1 - x0 ) * s / n, y = y0 + ( y1 - y0 ) * s / n;
            int    c = B.Col( x, y );
            double t = c >= 0 && fv.kx[B.Cell( c, B.cuK[li] )] > 0 ? res.t[B.Cell( c, B.cuK[li] )] : NAN;
            pts.push_back( { r3( std::hypot( x - x0, y - y0 ) ), std::isfinite( t ) ? json( r2( t ) ) : json( nullptr ) } );
        }

        profile = { { "layer", layer }, { "points", pts } };
    }

    // a sweep: the same board again with one setting stepped
    json sweep;

    if( r.contains( "sweep" ) && r["sweep"].is_object() )
    {
        const json& sw = r["sweep"];
        std::string param = sw.value( "param", std::string() );
        std::vector<double> values;

        if( sw.contains( "values" ) && sw["values"].is_array() )
        {
            for( const json& v : sw["values"] )
            {
                if( v.is_number() )
                    values.push_back( v.get<double>() );
            }
        }

        if( values.empty() || values.size() > 16 )
            throw ANALYSIS_ERROR( "A sweep needs 1 to 16 values." );

        if( param != "ambient_c" && param != "airflow_ms" && param != "power_scale" )
            throw ANALYSIS_ERROR( "A sweep steps ambient_c, airflow_ms or power_scale." );

        json rows = json::array();
        FV::MODEL saved = fv;

        for( double v : values )
        {
            fv = saved;

            if( param == "ambient_c" )
                fv.ambient = v;
            else if( param == "airflow_ms" )
                fv.airflow = std::max( 0.0, v );

            if( param == "power_scale" )
            {
                for( size_t c = 0; c < ncell; c++ )
                    fv.q[c] = qParts[c] * v + qCopper[c];
            }

            FV::SOLVER sv( fv );
            FV::RESULT rr = sv.Solve( so );
            json       per = json::object();
            double     worst = -INFINITY;

            for( size_t i : hot )
            {
                double tmax = -INFINITY;

                for( const auto& [c, w] : parts[i].heat )
                    tmax = std::max( tmax, rr.t[c] );

                per[parts[i].ref] = r2( tmax );
                worst = std::max( worst, tmax );
            }

            double bmax = -INFINITY;

            for( int li = 0; li < L; li++ )
            {
                if( B.cuK[li] < 0 )
                    continue;

                for( int c = 0; c < ncol; c++ )
                {
                    size_t cell = B.Cell( c, B.cuK[li] );

                    if( fv.kx[cell] > 0 )
                        bmax = std::max( bmax, rr.t[cell] );
                }
            }

            rows.push_back( { { "value", v }, { "junction_c", per }, { "hottest_c", std::isfinite( worst ) ? json( r2( worst ) ) : json( nullptr ) },
                              { "board_max_c", r2( bmax ) } } );
        }

        fv = saved;
        sweep = { { "param", param }, { "rows", rows } };
    }

    // the whole field for ParaView (VTK rectilinear grid, cell data)
    std::string vtk;

    if( r.value( "vtk", false ) )
    {
        std::ostringstream os;
        os.precision( 6 );
        os << "<?xml version=\"1.0\"?>\n<VTKFile type=\"RectilinearGrid\" version=\"0.1\">\n"
           << "<RectilinearGrid WholeExtent=\"0 " << B.nx << " 0 " << B.ny << " 0 " << B.nz << "\">\n"
           << "<Piece Extent=\"0 " << B.nx << " 0 " << B.ny << " 0 " << B.nz << "\">\n<CellData Scalars=\"T\">\n"
           << "<DataArray type=\"Float32\" Name=\"T\" format=\"ascii\">\n";

        for( size_t c = 0; c < ncell; c++ )
            os << ( fv.kx[c] > 0 ? (float) res.t[c] : std::nanf( "" ) ) << ( c % 16 == 15 ? "\n" : " " );

        os << "\n</DataArray>\n<DataArray type=\"Int32\" Name=\"part\" format=\"ascii\">\n";

        for( size_t c = 0; c < ncell; c++ )
            os << B.owner[c] << ( c % 32 == 31 ? "\n" : " " );

        os << "\n</DataArray>\n</CellData>\n<Coordinates>\n";

        for( const std::vector<double>* e : { &B.xs, &B.ys, &B.zs } )
        {
            os << "<DataArray type=\"Float64\" format=\"ascii\">\n";

            for( double v : *e )
                os << v << " ";

            os << "\n</DataArray>\n";
        }

        os << "</Coordinates>\n</Piece>\n</RectilinearGrid>\n</VTKFile>\n";
        vtk = os.str();
    }

    double secs = std::chrono::duration<double>( std::chrono::steady_clock::now() - t0 ).count();

    std::vector<std::string> summary;

    if( !maxRef.empty() )
        summary.push_back( "Hottest part: " + maxRef + " at " + Num( r2( maxJ ) ) + " C (ambient " + Num( ambient ) + " C)." );

    summary.push_back( "Board copper peaks at " + Num( r2( boardMaxC ) ) + " C on " + boardMaxLayer + "." );
    summary.push_back( Num( r2( inW ) ) + " W in: " + Num( r2( boardAirW ) ) + " W from the board's faces, "
                       + Num( r2( bodyAirW ) ) + " W from the parts' bodies"
                       + ( res.toLinksW > 0.0005 ? ", " + Num( r2( res.toLinksW ) ) + " W into sinks" : std::string() ) + "." );

    if( anyOver )
        summary.push_back( "Some parts run over their limits: see the findings." );

    json out = { { "ok", !anyOver && boardMaxC < 130 },
                 { "engine", "3d" },
                 { "ambient_c", ambient },
                 { "airflow_ms", airflow },
                 { "orientation", orientation },
                 { "max", { { "c", r2( maxJ ) }, { "ref", maxRef } } },
                 { "board_max", { { "c", r2( boardMaxC ) }, { "at", json::array( { r3( bmx ), r3( bmy ) } ) }, { "layer", boardMaxLayer } } },
                 { "parts", partsOut },
                 { "rails", railOut },
                 { "heat", { { "parts_w", r3( partsW ) }, { "copper_w", r3( copperW ) }, { "sources_w", r3( extraW ) },
                             { "in_w", r3( inW ) }, { "to_air_w", r3( res.toAirW ) }, { "convection_w", r3( convW ) },
                             { "radiation_w", r3( radW ) }, { "board_faces_w", r3( boardAirW ) },
                             { "part_bodies_w", r3( bodyAirW ) }, { "sinks", sinks } } },
                 { "coupling", coupling },
                 { "grid", { { "nx", B.nx }, { "ny", B.ny }, { "nz", B.nz }, { "cells", ncell }, { "unknowns", res.unknowns } } },
                 { "solver", { { "rounds", res.outer }, { "cg_iterations", res.cgIterations }, { "residual", res.residual },
                               { "settled", res.settled }, { "rail_passes", railPasses }, { "seconds", r2( secs ) } } },
                 { "stackup", m.stack.text },
                 { "findings", findings },
                 { "assumed", assumed },
                 { "notes", notes },
                 { "summary", summary } };

    // the grid's finest cell, for the answer
    double minX = INFINITY;

    for( size_t i = 0; i + 1 < B.xs.size(); i++ )
        minX = std::min( minX, B.xs[i + 1] - B.xs[i] );

    for( size_t i = 0; i + 1 < B.ys.size(); i++ )
        minX = std::min( minX, B.ys[i + 1] - B.ys[i] );

    out["grid"]["min_mm"] = r3( minX );

    if( wantMaps )
        out["maps"] = mapsOut;

    if( !view.empty() )
        out["view"] = view;

    if( !section.is_null() )
        out["section"] = section;

    if( !profile.is_null() )
        out["profile"] = profile;

    if( !sweep.is_null() )
        out["sweep"] = sweep;

    if( !vtk.empty() )
        out["vtk"] = vtk;

    return out;
}

} // namespace ANALYSIS
