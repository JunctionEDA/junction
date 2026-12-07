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

#include "si_check.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <mutex>
#include <regex>
#include <tuple>
#include <set>
#include <unordered_map>

namespace ANALYSIS
{

// ---------------------------------------------------------------- nets by name (router/netkind.ts, impedance.ts,
// ai/interfaces.ts)

static bool rx( const std::string& s, const char* aRe, bool aIcase = true )
{
    // the patterns are few and fixed: compile each once
    static std::map<std::pair<std::string, bool>, std::regex> cache;
    static std::mutex                                       lock;
    std::lock_guard<std::mutex>                             g( lock );
    auto key = std::make_pair( std::string( aRe ), aIcase );
    auto it = cache.find( key );

    if( it == cache.end() )
        it = cache.emplace( key, std::regex( aRe, aIcase ? std::regex::ECMAScript | std::regex::icase
                                                         : std::regex::ECMAScript ) ).first;

    return std::regex_search( s, it->second );
}


static std::string upper( std::string s )
{
    for( char& c : s )
        c = (char) std::toupper( (unsigned char) c );

    return s;
}


static const char* RF_CONTROL =
        R"((^|[/_\-(])(CS|NSS|SS|SCK|SCLK|CLK|MOSI|MISO|SDI|SDO|SDA|SCL|DIO\d*|GPIO\d*|IO\d+|IRQ|INT\d*|RST|RESET|NRST|BUSY|EN|ENABLE|TXD|RXD|CTS|RTS|PWR|SLEEP|WAKE|DATA|D\d+|LED|STATUS|BOOT|SEL|CTRL|CTL)\d*([_\-)]|$))";
static const char* RF_SUPPLY =
        R"((^|[/_\-(])((VCC|VDD|AVDD|DVDD|VBAT|VIN|VSYS|VREG|PWR|SUPPLY|BIAS)[_\-]?(RF|ANT)|(RF|ANT)[_\-]?(VCC|VDD|PWR|SUPPLY|BIAS))([_\-\d)]|$))";


double UsualImpedance( const std::string& net, bool paired )
{
    if( paired )
    {
        if( rx( net, R"(USB|(^|[/_(])D[+\-PM]\)?$)" ) )
            return 90;

        if( rx( net, R"(HDMI|TMDS|ETH|MDI|ENET|RGMII|LVDS|MIPI|DSI|CSI|SATA|TX|RX|TD|RD|CLK|CK)" ) )
            return 100;

        return 0;
    }

    return rx( net, R"((^|[/_\-(])(ANT|ANTENNA|RF|RFIO|RF_?IN|RF_?OUT)([_\-\d)]|$))" ) && !rx( net, RF_CONTROL )
                           && !rx( net, RF_SUPPLY )
                   ? 50
                   : 0;
}


bool IsPairNet( const std::string& net )
{
    static const std::regex re( R"(^(.*?)(\+|-|_P|_N|DP|DM|P|N)(\)?)$)" );
    std::smatch             m;

    if( !std::regex_match( net, m, re ) || !m[1].length() || IsSupply( net ) || rx( m[1].str(), R"((^|[/_(])V$)" ) )
        return false;

    std::string t = m[2].str();

    if( ( t == "P" || t == "N" ) && !rx( m[1].str(), "[A-Z0-9]$", false ) )
        return false;

    return true;
}


std::string NetKind( const std::string& net )
{
    bool paired = rx( net, R"((\+|-|_P|_N)\)?$)", false );

    if( IsSupply( net ) )
        return "supply";

    static const std::regex auto_re( R"(^Net-\((.+)-([^-]+)\)$)" );
    std::smatch             m;
    bool                    autoNamed = std::regex_match( net, m, auto_re );
    std::string             n;

    if( autoNamed )
        n = m[2].str();
    else
    {
        size_t slash = net.rfind( '/' );
        n = slash == std::string::npos ? net : net.substr( slash + 1 );
    }

    if( autoNamed && IsSupply( n ) )
        return "supply";

    if( autoNamed && rx( n, R"(^(Pad)?\d+$)" ) )
        return "digital";

    if( rx( n, R"(^(GPIO|GP|IO|P[A-Z]?)_?\d+([_.\-]|$))" ) )
        return "digital";

    if( UsualImpedance( net, false ) || ( rx( n, R"(^(ANT\d*|RF\w*|ANTENNA)$)" ) && !rx( n, RF_CONTROL ) )
        || ( autoNamed && rx( m[1].str(), R"(^(AE|ANT)\d+$)" ) ) )
        return "rf";

    if( rx( n, R"((^|[_\-.])(SW|LX|PHASE|PH|BST|SWN|GATE|HG|LG|HDRV|LDRV|UGATE|LGATE)\d*([_\-.]|$))" )
        && !rx( n, R"(SW(D|O|CLK|DIO))" ) && ( autoNamed || !rx( n, R"(^SW\d+$)" ) ) )
        return "switching";

    if( autoNamed && rx( n, R"(^(BOOT|CB|BS)$)" ) )
        return "switching";

    if( rx( n, R"((^|[_\-.])(AIN|ADC|DAC|VREF|AREF|REF|MIC|AUDIO|AUD|LINE_?IN|LINE_?OUT|HP_?[LR]|SENSE|SNS|ISENSE|ISNS|VSENSE|THERM|NTC|XTAL|XIN|XOUT|XI|XO|XC|XL|OSC_?IN|OSC_?OUT|OSCI|OSCO|COMP|FB|VFB|ANALOG|ANA)[A-Z]?\d*([_\-.+]|$))" ) )
        return "analog";

    if( ( paired && IsPairNet( net ) ) || rx( n, R"((CLK|SCK|LRCK|CLOCK)\d*(_\w+)?$)" )
        || rx( n, R"((^|[_\-.])CK\d*$)" ) )
        return "fast";

    return "digital";
}


std::string PairInterface( const std::string& aName )
{
    std::string n = upper( aName );

    if( rx( n, R"(SS[TR]X|USB3|USB_?SS)", false ) )
        return "usb3";
    if( rx( n, R"(HDMI|TMDS)", false ) )
        return "hdmi";
    if( rx( n, R"((^|_)E?DP\d?_?(ML|LANE|AUX|TX)|DISPLAYPORT)", false ) )
        return "displayport";
    if( rx( n, R"(PCIE|PEX|(^|_)PE[TR]|SGMII)", false ) )
        return "pcie";
    if( rx( n, R"(SATA)", false ) )
        return "sata";
    if( rx( n, R"(CSI|DSI|MIPI)", false ) )
        return "mipi";
    if( rx( n, R"(LVDS)", false ) )
        return "lvds";
    if( rx( n, R"(MDI|ETH|ENET|(^|_)T[RD]D?\d?_?$|(^|_)RD\d?_?$|PHY_?[TR]X)", false ) )
        return "ethernet";
    if( rx( n, R"(DQS|(^|_)CK\d?_?$|DDR|MEM_?CLK)", false ) )
        return "ddr3";
    if( rx( n, R"(USB|(^|_)U?D_?$|(^|_)D[PM]?_?$)", false ) )
        return "usb2";

    return "";
}


double LineRateGbps( const std::string& aIface )
{
    static const std::map<std::string, double> rates = {
        { "usb2", 0.48 }, { "usb3", 10 },  { "hdmi", 6 },   { "displayport", 8.1 }, { "pcie", 16 },
        { "sata", 6 },    { "ethernet", 0.25 }, { "mipi", 2.5 }, { "lvds", 1 },     { "ddr1", 0.4 },
        { "ddr2", 0.8 },  { "ddr3", 1.6 }, { "ddr4", 3.2 }, { "ddr5", 6.4 },        { "lpddr4", 4.27 },
        { "sdram", 0.2 }, { "emmc", 0.4 }, { "sd", 0.21 },  { "qspi", 0.27 },
    };
    auto it = rates.find( aIface );
    return it == rates.end() ? -1 : it->second;
}


// ---------------------------------------------------------------- the stackup (integrity-base.ts)

namespace
{

struct STACK_ITEM
{
    bool        cu;
    std::string name;
    double      t, z, er;
};


std::vector<STACK_ITEM> itemsOf( const STACK& s )
{
    std::vector<STACK_ITEM> out;

    for( const CU_LAYER& c : s.cu )
        out.push_back( { true, c.name, c.t, c.z, 0 } );

    for( const DIEL_LAYER& d : s.diel )
        out.push_back( { false, d.name, d.t, d.z, d.er } );

    std::stable_sort( out.begin(), out.end(),
                      []( const STACK_ITEM& a, const STACK_ITEM& b )
                      {
                          return a.z < b.z || ( a.z == b.z && a.cu && !b.cu && a.t > 0 );
                      } );

    // a dielectric KiCad built of sublayers is one item of the stackup (BOARD_STACKUP::GetDrillDepth halves the
    // whole of it): adjacent dielectrics are joined, their er weighted by thickness
    std::vector<STACK_ITEM> joined;

    for( const STACK_ITEM& it : out )
    {
        if( !it.cu && !joined.empty() && !joined.back().cu )
        {
            STACK_ITEM& d = joined.back();
            double      t = d.t + it.t;
            d.er = t > 0 ? ( d.er * d.t + it.er * it.t ) / t : d.er;
            d.t = t;
            continue;
        }

        joined.push_back( it );
    }

    return joined;
}


struct STACK_VIEW
{
    const STACK&            s;
    std::vector<STACK_ITEM> items;

    explicit STACK_VIEW( const STACK& aStack ) : s( aStack ), items( itemsOf( aStack ) ) {}

    /// Dielectric between two copper layers: thickness and thickness-weighted er.
    void Between( const std::string& a, const std::string& b, double& h, double& er ) const
    {
        const CU_LAYER* ca = s.Cu( a );
        const CU_LAYER* cb = s.Cu( b );
        h = 0;
        er = 4.4;

        if( !ca || !cb )
            return;

        const CU_LAYER* top = ca->z <= cb->z ? ca : cb;
        const CU_LAYER* bot = ca->z <= cb->z ? cb : ca;
        double          e = 0;

        for( const DIEL_LAYER& d : s.diel )
        {
            if( d.z >= top->z + top->t - 1e-9 && d.z + d.t <= bot->z + 1e-9 )
            {
                h += d.t;
                e += d.t * d.er;
            }
        }

        er = h > 0 ? e / h : 4.4;
    }

    /// A via barrel's length past copper layer `from` to the far face of `to`, and the dielectric's er along it.
    void Barrel( const std::string& from, const std::string& to, double& len, double& er ) const
    {
        const CU_LAYER* a = s.Cu( from );
        const CU_LAYER* b = s.Cu( to );
        len = 0;
        er = 4.4;

        if( !a || !b || a == b )
            return;

        bool   down = b->z > a->z;
        double e = 0, de = 0;

        for( const STACK_ITEM& it : items )
        {
            double z0 = it.z, z1 = it.z + it.t;
            bool   inside = down ? z0 >= a->z + a->t - 1e-9 && z1 <= b->z + b->t + 1e-9
                                 : z0 >= b->z - 1e-9 && z1 <= a->z + 1e-9;

            if( !inside )
                continue;

            len += it.t;

            if( !it.cu )
            {
                e += it.t * it.er;
                de += it.t;
            }
        }

        er = de > 0 ? e / de : 4.4;
    }

    /// BOARD_STACKUP::GetDrillDepth( start, end ).
    double DrillDepth( const std::string& start, const std::string& end ) const
    {
        const CU_LAYER* cs = s.Cu( start );
        const CU_LAYER* ce = s.Cu( end );
        bool            fromTop = ( cs ? cs->z : 0 ) <= ( ce ? ce->z : 0 );
        std::vector<STACK_ITEM> list = items;

        if( !fromTop )
            std::reverse( list.begin(), list.end() );

        double total = 0;
        bool   half = false;

        for( const STACK_ITEM& it : list )
        {
            total += half ? it.t / 2 : it.t;

            if( half )
                return total;

            if( it.cu && it.name == end )
                half = true;
        }

        return total;
    }
};


// ---------------------------------------------------------------- which pour lies under a point

constexpr double ROW = 0.5;

struct FILL_RING
{
    std::string                               net;
    const RINGS*                              rings;
    double                                    x0, y0, x1, y1;
    std::unordered_map<int, std::vector<std::pair<int, int>>> rows;   ///< row -> (ring, edge)
};


class FILL_INDEX
{
public:
    void Add( const PHYS_FILL& f )
    {
        if( f.net.empty() || f.rings.empty() )
            return;

        FILL_RING r;
        r.net = f.net;
        r.rings = &f.rings;
        r.x0 = r.y0 = INFINITY;
        r.x1 = r.y1 = -INFINITY;
        bool any = false;

        for( int ri = 0; ri < (int) f.rings.size(); ri++ )
        {
            const RING& pts = f.rings[ri];

            if( pts.size() < 3 )
                continue;

            any = true;
            int n = (int) pts.size();

            for( int i = 0; i < n; i++ )
            {
                const PT& a = pts[i];
                const PT& b = pts[( i + 1 ) % n];
                r.x0 = std::min( r.x0, a.x );
                r.x1 = std::max( r.x1, a.x );
                r.y0 = std::min( r.y0, a.y );
                r.y1 = std::max( r.y1, a.y );
                int lo = (int) std::floor( std::min( a.y, b.y ) / ROW );
                int hi = (int) std::floor( std::max( a.y, b.y ) / ROW );

                for( int row = lo; row <= hi; row++ )
                    r.rows[row].emplace_back( ri, i );
            }
        }

        if( any )
            m_rings.push_back( std::move( r ) );
    }

    bool Empty() const { return m_rings.empty(); }

    /// The net whose fill covers the point, "" when none does.
    const std::string& NetAt( double x, double y ) const
    {
        static const std::string none;

        for( const FILL_RING& r : m_rings )
        {
            if( x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1 )
                continue;

            auto it = r.rows.find( (int) std::floor( y / ROW ) );

            if( it == r.rows.end() )
                continue;

            bool c = false;

            for( const auto& [ri, i] : it->second )
            {
                const RING& p = ( *r.rings )[ri];
                const PT&   a = p[i];
                const PT&   b = p[( i + 1 ) % p.size()];

                if( ( a.y > y ) != ( b.y > y ) && x < ( b.x - a.x ) * ( y - a.y ) / ( b.y - a.y ) + a.x )
                    c = !c;
            }

            if( c )
                return r.net;
        }

        return none;
    }

private:
    std::vector<FILL_RING> m_rings;
};


bool insideRing( const RING& pts, double x, double y )
{
    bool c = false;

    for( size_t i = 0, j = pts.size() - 1; i < pts.size(); j = i++ )
    {
        const PT& pi = pts[i];
        const PT& pj = pts[j];

        if( ( pi.y > y ) != ( pj.y > y ) && x < ( pj.x - pi.x ) * ( y - pi.y ) / ( pj.y - pi.y ) + pi.x )
            c = !c;
    }

    return c;
}


bool inKeepout( const PHYS_KEEPOUT& k, double x, double y )
{
    return x >= k.x0 && x <= k.x1 && y >= k.y0 && y <= k.y1 && insideRing( k.pts, x, y );
}


bool isAntenna( const PHYS_FP& f )
{
    std::string s = f.lib + " " + f.value;
    bool        coax = rx( s, R"(u\.?fl|sma\b|sma[-_]|ipex|mmcx|mhf|coax|w\.?fl|hirose_u)" );
    return ( rx( f.ref, R"(^(AE|ANT)\d)" ) || rx( s, "antenna" ) ) && !coax
           && !rx( s, R"(NFC|RFID|13\.56|QI\b|WPC|LOOP)" );
}


/// The point of a track at u and its direction there (integrity-base.ts trackAt).
void trackAt( const PHYS_TRACK& t, double u, double& x, double& y, double& dx, double& dy )
{
    if( t.arc )
    {
        double ang = t.a0 + t.sweep * u;
        double s = t.sweep >= 0 ? 1 : -1;
        x = t.cx + t.r * std::cos( ang );
        y = t.cy + t.r * std::sin( ang );
        dx = -std::sin( ang ) * s;
        dy = std::cos( ang ) * s;
        return;
    }

    double L = std::hypot( t.x2 - t.x1, t.y2 - t.y1 );

    if( !( L > 0 ) )
        L = 1;

    x = t.x1 + ( t.x2 - t.x1 ) * u;
    y = t.y1 + ( t.y2 - t.y1 ) * u;
    dx = ( t.x2 - t.x1 ) / L;
    dy = ( t.y2 - t.y1 ) / L;
}


double trackLength( const PHYS_TRACK& t )
{
    if( !t.arc )
        return std::hypot( t.x2 - t.x1, t.y2 - t.y1 );

    double s = 0;
    PT     p = t.At( 0 );

    for( int i = 1; i <= 48; i++ )
    {
        PT q = t.At( i / 48.0 );
        s += std::hypot( q.x - p.x, q.y - p.y );
        p = q;
    }

    return s;
}


double segDist( double x1, double y1, double x2, double y2, double x, double y )
{
    double vx = x2 - x1, vy = y2 - y1, L2 = vx * vx + vy * vy;
    double u = L2 > 0 ? std::clamp( ( ( x - x1 ) * vx + ( y - y1 ) * vy ) / L2, 0.0, 1.0 ) : 0;
    return std::hypot( x1 + vx * u - x, y1 + vy * u - y );
}


double distToTrack( const PHYS_TRACK& t, double x, double y )
{
    if( !t.arc )
        return segDist( t.x1, t.y1, t.x2, t.y2, x, y );

    double best = INFINITY;
    PT     p = t.At( 0 );

    for( int i = 1; i <= 48; i++ )
    {
        PT q = t.At( i / 48.0 );
        best = std::min( best, segDist( p.x, p.y, q.x, q.y, x, y ) );
        p = q;
    }

    return best;
}


/// Math.round, which rounds halves up.
double jsRound( double v )
{
    return std::floor( v + 0.5 );
}


std::string N( double v )
{
    return Num( v, 3 );
}


std::string where( const PT& p )
{
    return "(" + N( p.x ) + ", " + N( p.y ) + ")";
}


PT at2( double x, double y )
{
    return { R2( x ), R2( y ) };
}


constexpr double C_MM_NS = 299.792458;
constexpr double FENCE_REACH = 2.5;
const char*      USB_SLOW = R"(CC\d|SBU|VBUS|_ID$|PWR|_EN|FLT|OC|DET|VCONN|_SEL)";


struct REF
{
    int         layer = -1;
    std::string net;
    double      h = 0;
    bool        adjacent = false;
    bool        valid = false;
};


enum class STATE
{
    SOLID,
    EDGE,
    FAR_,
    GAP,
    SKIP
};


struct RUN_PIECE
{
    PT          at;
    double      len;
    int         layer;
    std::string ref;
};

} // namespace


/// The interface a net belongs to and its line rate (si-check.ts rateOf).
static void rateOf( const std::string& net, const SI_OPTIONS& o, std::string& iface, std::optional<double>& rate )
{
    std::string b = Bare( net );
    rate.reset();

    auto rb = o.rates.find( b );

    if( rb == o.rates.end() )
        rb = o.rates.find( net );

    if( rb != o.rates.end() )
    {
        iface = PairInterface( b );
        rate = rb->second;
        return;
    }

    iface = PairInterface( b );
    std::string u = upper( b );

    if( iface.empty() && rx( u, R"((^|[^A-Z])D[+-]$|\dD[+-]$|_D[PNM]$)", false ) )
        iface = "usb2";

    if( iface == "usb2" && rx( u, USB_SLOW, false ) )
        iface = "";

    if( iface.empty() )
    {
        if( rx( u, R"(^(E?MMC))", false ) )
            iface = "emmc";
        else if( rx( u, R"(^(U?SD(IO)?\d*|TF)[_.])", false ) )
            iface = "sd";
        else if( rx( u, R"(QSPI|OSPI|QIO|FLASH_?(IO|D)\d)", false ) )
            iface = "qspi";
        else if( rx( u, R"(^(DDR\d?|DQ\d|DQS|DM\d|MA\d|BA\d|RAS|CAS|ODT|CKE))", false ) )
            iface = "ddr3";
    }

    if( o.rateGbps > 0 )
    {
        rate = o.rateGbps;
        return;
    }

    double r = iface.empty() ? -1 : LineRateGbps( iface );

    if( r >= 0 )
        rate = r;
}


SI_RESULT SiCheck( const PHYSICS& m, const SI_OPTIONS& o )
{
    SI_RESULT        res;
    const STACK_VIEW stack( m.stack );
    const int        NL = (int) m.copper.size();

    std::vector<FILL_INDEX> fills( NL );

    for( const PHYS_FILL& f : m.fills )
    {
        if( f.li >= 0 && f.li < NL )
            fills[f.li].Add( f );
    }

    // the copper of each net, nets in the order first met (tracks, then pads, then vias)
    std::vector<std::string>                     trackNets, viaNets;
    std::map<std::string, std::vector<int>>      ncTracks, ncPads, ncVias;

    for( int i = 0; i < (int) m.tracks.size(); i++ )
    {
        const std::string& n = m.tracks[i].net;

        if( n.empty() )
            continue;

        if( !ncTracks.count( n ) )
            trackNets.push_back( n );

        ncTracks[n].push_back( i );
    }

    for( const PHYS_FP& f : m.footprints )
    {
        for( int pi : f.pads )
        {
            if( !m.pads[pi].net.empty() )
                ncPads[m.pads[pi].net].push_back( pi );
        }
    }

    for( int i = 0; i < (int) m.vias.size(); i++ )
    {
        const std::string& n = m.vias[i].net;

        if( n.empty() )
            continue;

        if( !ncVias.count( n ) )
            viaNets.push_back( n );

        ncVias[n].push_back( i );
    }

    auto list = []( const std::map<std::string, std::vector<int>>& mp, const std::string& k ) -> const std::vector<int>&
    {
        static const std::vector<int> none;
        auto                          it = mp.find( k );
        return it == mp.end() ? none : it->second;
    };

    const double margin = o.margin > 0 ? o.margin : 3;
    const double step = o.step > 0.01 ? o.step : 0.1;
    const double reach = o.returnViaMm > 0 ? o.returnViaMm : 5.08;
    const double perf = o.perforationMm > 0 ? o.perforationMm : 0.6;
    const double residual = o.hasBackdrillResidual && o.backdrillResidualMm >= 0 ? o.backdrillResidualMm : 0.2;
    const double oversize = o.hasBackdrillOversize && o.backdrillOversize >= 0 ? o.backdrillOversize : 0.2;

    std::vector<SI_FINDING>& findings = res.findings;
    std::vector<std::string>& notes = res.notes;

    if( m.stack.assumed )
    {
        notes.push_back( "The board has no physical stackup, so the usual one for " + std::to_string( NL )
                         + " layers was assumed (" + m.stack.text
                         + "). Set it in Board Setup > Physical Stackup (board.stackup()) for true heights and stub "
                           "lengths." );
    }

    if( m.unfilledZones )
    {
        SI_FINDING f;
        f.rule = "zones.unfilled";
        f.level = "warning";
        f.text = std::to_string( m.unfilledZones ) + ( m.unfilledZones > 1 ? " zones are" : " zone is" )
                 + " not filled, so their copper is not counted as a reference plane. Fill the zones (Edit > Fill All "
                   "Zones, or the fill_zones edit) and run the check again.";
        findings.push_back( f );
    }

    // ---- the nets
    std::vector<std::string> nets;

    if( !o.nets.empty() )
    {
        for( const std::string& want : o.nets )
        {
            std::string hit;

            for( const std::vector<std::string>* l : { &trackNets, &viaNets } )
            {
                for( const std::string& k : *l )
                {
                    if( k == want || Bare( k ) == Bare( want ) )
                    {
                        hit = k;
                        break;
                    }
                }

                if( !hit.empty() )
                    break;
            }

            if( hit.empty() )
                throw ANALYSIS_ERROR( "There is no routed net " + want + " on the board." );

            nets.push_back( hit );
        }
    }
    else
    {
        for( const std::string& net : trackNets )
        {
            if( rx( net, R"(^/?unconnected-)" ) || IsSupply( net ) || IsGround( net ) )
                continue;

            if( o.all )
            {
                nets.push_back( net );
                continue;
            }

            std::string           kind = NetKind( net ), iface;
            std::optional<double> rate;
            rateOf( net, o, iface, rate );

            if( kind == "rf" || kind == "fast" || UsualImpedance( net, IsPairNet( net ) ) > 0 || !iface.empty() )
                nets.push_back( net );
        }

        std::sort( nets.begin(), nets.end() );
    }

    // ---- keep-outs, antennas, ground vias
    auto voidedBetween = [&]( int i, int j, double x, double y )
    {
        int lo = std::min( i, j ), hi = std::max( i, j );

        if( hi - lo < 2 )
            return false;

        for( int q = lo + 1; q < hi; q++ )
        {
            bool any = false;

            for( const PHYS_KEEPOUT& k : m.keepouts )
            {
                if( k.noPour && k.on[q] && inKeepout( k, x, y ) )
                {
                    any = true;
                    break;
                }
            }

            if( !any )
                return false;
        }

        return true;
    };

    struct BOX
    {
        double x0, y0, x1, y1;
    };

    std::vector<BOX>                 antBoxes;
    std::vector<const PHYS_KEEPOUT*> antZones;

    for( const PHYS_FP& f : m.footprints )
    {
        if( !isAntenna( f ) )
            continue;

        for( int pi : f.pads )
        {
            const PHYS_PAD& p = m.pads[pi];
            double          r = std::max( p.w, p.h ) / 2 + 0.3;
            antBoxes.push_back( { p.x - r, p.y - r, p.x + r, p.y + r } );
        }

        for( const PHYS_KEEPOUT& k : m.keepouts )
        {
            if( !k.noPour || std::find( antZones.begin(), antZones.end(), &k ) != antZones.end() )
                continue;

            bool hit = inKeepout( k, f.x, f.y );

            for( size_t q = 0; !hit && q < f.pads.size(); q++ )
                hit = inKeepout( k, m.pads[f.pads[q]].x, m.pads[f.pads[q]].y );

            if( hit )
                antZones.push_back( &k );
        }
    }

    auto inAntenna = [&]( double x, double y )
    {
        for( const BOX& b : antBoxes )
        {
            if( x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 )
                return true;
        }

        for( const PHYS_KEEPOUT* k : antZones )
        {
            if( inKeepout( *k, x, y ) )
                return true;
        }

        return false;
    };

    std::vector<PT> gndVias;

    for( const PHYS_VIA& v : m.vias )
    {
        if( IsGround( v.net ) )
            gndVias.push_back( { v.x, v.y } );
    }

    for( const PHYS_FP& f : m.footprints )
    {
        for( int pi : f.pads )
        {
            if( m.pads[pi].thruHole && IsGround( m.pads[pi].net ) )
                gndVias.push_back( { m.pads[pi].x, m.pads[pi].y } );
        }
    }

    // ---- the reference under a point of a layer
    auto look = [&]( int i, int dir, double x, double y, const std::string& own ) -> REF
    {
        for( int j = i + dir; j >= 0 && j < NL; j += dir )
        {
            const std::string& net = fills[j].NetAt( x, y );

            if( !net.empty() && net != own )
            {
                REF r;
                r.valid = true;
                r.layer = j;
                r.net = net;
                double er;
                stack.Between( m.copper[i].name, m.copper[j].name, r.h, er );
                r.adjacent = j == i + dir;
                return r;
            }
        }

        return REF();
    };

    auto nearest = []( const REF& up, const REF& down ) -> REF
    {
        if( up.valid && down.valid )
            return up.h <= down.h ? up : down;

        return up.valid ? up : down;
    };

    struct CAP
    {
        std::string ref;
        double      d = INFINITY;
        bool        valid = false;
    };

    auto capsBetween = [&]( const std::string& a, const std::string& b, double x, double y ) -> CAP
    {
        CAP best;

        for( const PHYS_FP& f : m.footprints )
        {
            if( !rx( f.ref, R"(^C\d)" ) )
                continue;

            bool ha = false, hb = false;

            for( int pi : f.pads )
            {
                ha = ha || m.pads[pi].net == a;
                hb = hb || m.pads[pi].net == b;
            }

            if( !ha || !hb )
                continue;

            double d = std::hypot( f.x - x, f.y - y );

            if( !best.valid || d < best.d )
                best = { f.ref, d, true };
        }

        return best;
    };

    auto viaReach = [&]( const std::string& net, int la, int lb, double x, double y )
    {
        double best = INFINITY;
        int    lo = std::min( la, lb ), hi = std::max( la, lb );

        for( int vi : list( ncVias, net ) )
        {
            const PHYS_VIA& v = m.vias[vi];

            if( !v.layers.empty() && v.layers.front() <= lo && v.layers.back() >= hi )
                best = std::min( best, std::hypot( v.x - x, v.y - y ) );
        }

        for( int pi : list( ncPads, net ) )
        {
            if( m.pads[pi].thruHole )
                best = std::min( best, std::hypot( m.pads[pi].x - x, m.pads[pi].y - y ) );
        }

        return best;
    };

    auto refName = [&]( const REF& r )
    {
        return m.copper[r.layer].name + " " + Bare( r.net );
    };

    auto makeFinding = []( const char* aRule, const char* aLevel, const std::string& aNet, std::string aText )
    {
        SI_FINDING f;
        f.rule = aRule;
        f.level = aLevel;
        f.net = aNet;
        f.text = std::move( aText );
        return f;
    };

    for( const std::string& net : nets )
    {
        const std::vector<int>& tracks = list( ncTracks, net );
        const std::vector<int>& vias = list( ncVias, net );

        struct HOLE
        {
            double x, y, r;
        };

        std::vector<HOLE> holes;

        for( int vi : vias )
            holes.push_back( { m.vias[vi].x, m.vias[vi].y, m.vias[vi].size / 2 } );

        for( int pi : list( ncPads, net ) )
        {
            const PHYS_PAD& p = m.pads[pi];

            if( p.thruHole && p.drill > 0 )
                holes.push_back( { p.x, p.y, std::max( p.w, p.h ) / 2 } );
        }

        std::string           iface;
        std::optional<double> rate;
        rateOf( net, o, iface, rate );

        const std::string kind = NetKind( net );
        const bool        rfNet = kind == "rf";
        const bool        hasRate = rate && *rate != 0;
        const double      riseMm = ( hasRate ? std::max( 30.0, std::min( 1000.0, 0.3 * 1000 / *rate ) ) : 1000 ) * 0.16;
        const double      warnMm = rfNet ? perf : std::max( perf, riseMm / 80 );
        const double      errMm = rfNet ? 1 : std::max( warnMm * 2, riseMm / 25 );

        // the footprints the net's pads belong to: their pad entries
        std::vector<BOX>               boxes;
        std::vector<std::array<double, 3>> rings;

        for( const PHYS_FP& f : m.footprints )
        {
            bool mine = false;

            for( int pi : f.pads )
                mine = mine || m.pads[pi].net == net;

            if( !mine )
                continue;

            double x0 = INFINITY, y0 = INFINITY, x1 = -INFINITY, y1 = -INFINITY;
            std::vector<std::array<double, 3>> all;

            for( int pi : f.pads )
            {
                const PHYS_PAD& p = m.pads[pi];
                all.push_back( { p.x, p.y, std::max( p.w, p.h ) / 2 } );
            }

            for( const auto& h : f.npth )
                all.push_back( { h[0], h[1], std::max( h[2], h[3] ) / 2 } );

            for( const auto& a : all )
            {
                x0 = std::min( x0, a[0] - a[2] );
                y0 = std::min( y0, a[1] - a[2] );
                x1 = std::max( x1, a[0] + a[2] );
                y1 = std::max( y1, a[1] + a[2] );
            }

            if( std::isfinite( x0 ) && std::hypot( x1 - x0, y1 - y0 ) <= 12 )
                boxes.push_back( { x0 - 0.5, y0 - 0.5, x1 + 0.5, y1 + 0.5 } );
            else
            {
                for( const auto& a : all )
                    rings.push_back( { a[0], a[1], a[2] + 0.5 } );
            }
        }

        auto inPadEntry = [&]( double x, double y )
        {
            for( const BOX& b : boxes )
            {
                if( x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1 )
                    return true;
            }

            for( const auto& c : rings )
            {
                if( std::hypot( x - c[0], y - c[1] ) <= c[2] )
                    return true;
            }

            return false;
        };

        double entry = 0, shortLen = 0;
        int    shortGaps = 0;
        std::vector<std::pair<std::string, double>> refLen;
        auto addRef = [&]( const std::string& k, double v )
        {
            for( auto& e : refLen )
            {
                if( e.first == k )
                {
                    e.second += v;
                    return;
                }
            }

            refLen.emplace_back( k, v );
        };

        double total = 0, solid = 0, gap = 0, edge = 0, far = 0, antenna = 0;
        int    splits = 0, fenceN = 0, unfenced = 0, perforations = 0;
        bool   hasUnfencedAt = false;
        PT     unfencedAt;
        std::vector<RUN_PIECE> gaps, edges, fars;

        for( int ti : tracks )
        {
            const PHYS_TRACK& t = m.tracks[ti];

            if( t.li < 0 || t.li >= NL )
                continue;

            double L = trackLength( t );

            if( L < 1e-6 )
                continue;

            total += L;

            int    n = std::max( 1, (int) std::ceil( L / step ) );
            double ds = L / n;

            struct RUN
            {
                STATE       state;
                std::string ref;
                double      len;
                PT          at;
            };

            std::optional<RUN> run;
            REF                lastRef;
            bool               hasGapSince = false;
            PT                 gapSince;

            auto close = [&]()
            {
                if( !run )
                    return;

                if( run->state == STATE::GAP )
                {
                    if( run->len <= perf )
                        perforations++;
                    else if( run->len <= warnMm )
                    {
                        shortGaps++;
                        shortLen += run->len;
                    }
                    else
                        gaps.push_back( { run->at, run->len, t.li, "" } );
                }
                else if( run->state == STATE::EDGE && run->len >= std::max( 0.5, warnMm ) )
                    edges.push_back( { run->at, run->len, t.li, "" } );
                else if( run->state == STATE::FAR_ && run->len >= 0.5 )
                    fars.push_back( { run->at, run->len, t.li, run->ref } );

                run.reset();
            };

            for( int k = 0; k < n; k++ )
            {
                double u = ( k + 0.5 ) / n;
                double px, py, pdx, pdy;
                trackAt( t, u, px, py, pdx, pdy );
                double len = ds;
                STATE  state;
                REF    ref;

                if( inAntenna( px, py ) )
                {
                    antenna += len;
                    continue;
                }

                if( rfNet )
                {
                    fenceN++;
                    double nx = -pdy, ny = pdx;
                    bool   l = false, rt = false;

                    for( const PT& g : gndVias )
                    {
                        double dx = g.x - px, dy = g.y - py;

                        if( std::hypot( dx, dy ) > FENCE_REACH )
                            continue;

                        double s = dx * nx + dy * ny;

                        if( s > t.w / 2 )
                            l = true;
                        else if( s < -t.w / 2 )
                            rt = true;

                        if( l && rt )
                            break;
                    }

                    if( !l || !rt )
                    {
                        unfenced++;

                        if( !hasUnfencedAt )
                        {
                            unfencedAt = at2( px, py );
                            hasUnfencedAt = true;
                        }
                    }
                }

                bool inHole = false;

                for( const HOLE& hl : holes )
                {
                    if( std::hypot( hl.x - px, hl.y - py ) < hl.r + 0.35 + t.w / 2 )
                    {
                        inHole = true;
                        break;
                    }
                }

                if( inHole || ( !rfNet && inPadEntry( px, py ) ) )
                {
                    state = STATE::SKIP;
                    entry += len;
                }
                else
                {
                    REF up = look( t.li, -1, px, py, net ), down = look( t.li, 1, px, py, net );
                    ref = nearest( up, down );
                    std::vector<REF> adj;

                    if( up.valid && up.adjacent )
                        adj.push_back( up );

                    if( down.valid && down.adjacent )
                        adj.push_back( down );

                    bool coplanar = false;

                    if( ref.valid && adj.empty() && voidedBetween( t.li, ref.layer, px, py ) )
                    {
                        adj.push_back( ref );
                        const FILL_INDEX& own = fills[t.li];
                        double            nx = -pdy, ny = pdx;
                        const REF         R = ref;

                        auto beside = [&]( double sg )
                        {
                            for( double d = 0.05; d <= 1; d += 0.05 )
                            {
                                const std::string& q = own.NetAt( px + sg * nx * ( t.w / 2 + d ),
                                                                  py + sg * ny * ( t.w / 2 + d ) );

                                if( !q.empty() )
                                    return q == R.net || IsGround( q );
                            }

                            return false;
                        };

                        coplanar = beside( 1 ) && beside( -1 );
                    }

                    if( !ref.valid )
                        state = STATE::GAP;
                    else if( adj.empty() )
                        state = STATE::FAR_;
                    else if( coplanar )
                        state = STATE::SOLID;
                    else
                    {
                        ref = adj[0];

                        for( const REF& a : adj )
                        {
                            if( a.h < ref.h )
                                ref = a;
                        }

                        double off = t.w / 2 + std::min( margin * ref.h, std::max( 1.0, 4 * t.w ) );
                        const FILL_INDEX& fi = fills[ref.layer];
                        double            nx = -pdy, ny = pdx;
                        bool              side = true;

                        for( double d : { off, off / 2 } )
                        {
                            if( fi.NetAt( px + nx * d, py + ny * d ) != ref.net
                                || fi.NetAt( px - nx * d, py - ny * d ) != ref.net )
                            {
                                side = false;
                                break;
                            }
                        }

                        state = side ? STATE::SOLID : STATE::EDGE;
                    }
                }

                if( state == STATE::SKIP )
                    continue;

                if( ref.valid )
                {
                    std::string key = refName( ref );
                    addRef( key, len );

                    if( lastRef.valid && lastRef.net != ref.net && ( state == STATE::SOLID || state == STATE::EDGE ) )
                    {
                        splits++;
                        CAP  cap = capsBetween( lastRef.net, ref.net, px, py );
                        bool ok = cap.valid && cap.d <= reach;
                        PT   here = at2( px, py );
                        SI_FINDING f;

                        if( ok )
                        {
                            f = makeFinding( "plane.split", "note", net,
                                             Bare( net ) + " crosses from " + Bare( lastRef.net ) + " to "
                                                     + Bare( ref.net ) + " under it near " + where( here ) + "; "
                                                     + cap.ref + " between the two, " + N( R2( cap.d ) )
                                                     + " mm away, carries the return current across." );
                        }
                        else
                        {
                            f = makeFinding( "plane.split", "error", net,
                                             Bare( net ) + " crosses a split in its reference plane near "
                                                     + where( here ) + ": " + m.copper[lastRef.layer].name + " "
                                                     + Bare( lastRef.net ) + " on one side, " + m.copper[ref.layer].name
                                                     + " " + Bare( ref.net )
                                                     + " on the other. Its return current has to find its way round "
                                                       "the split"
                                                     + ( cap.valid ? " (the nearest capacitor between them, " + cap.ref
                                                                             + ", is " + N( R2( cap.d ) ) + " mm away)"
                                                                   : std::string() )
                                                     + ". Route it over one plane, or put a 100 nF stitching capacitor "
                                                       "between "
                                                     + Bare( lastRef.net ) + " and " + Bare( ref.net )
                                                     + " right where it crosses." );
                        }

                        f.layer = m.copper[t.li].name;
                        f.hasAt = true;
                        f.at = hasGapSince ? gapSince : here;
                        f.refs = { refName( lastRef ), key };
                        findings.push_back( f );
                    }

                    if( state == STATE::SOLID || state == STATE::EDGE )
                    {
                        lastRef = ref;
                        hasGapSince = false;
                    }
                }
                else if( !hasGapSince )
                {
                    gapSince = at2( px, py );
                    hasGapSince = true;
                }

                if( state == STATE::SOLID )
                    solid += len;
                else if( state == STATE::EDGE )
                    edge += len;
                else if( state == STATE::GAP )
                    gap += len;
                else if( state == STATE::FAR_ )
                    far += len;

                std::string refKey = ref.valid ? refName( ref ) : std::string();

                if( !run || run->state != state || ( state == STATE::FAR_ && run->ref != refKey ) )
                {
                    close();
                    run = RUN{ state, refKey, 0, at2( px, py ) };
                }

                run->len += len;
            }

            close();
        }

        // the same stretch found twice (two track pieces drawn over each other) is one finding
        auto once = []( std::vector<RUN_PIECE>& l )
        {
            std::set<std::tuple<int, double, double, double>> seen;
            std::vector<RUN_PIECE>                            out;

            for( const RUN_PIECE& g : l )
            {
                auto k = std::make_tuple( g.layer, jsRound( g.at.x * 10 ), jsRound( g.at.y * 10 ),
                                          jsRound( g.len * 10 ) );

                if( seen.insert( k ).second )
                    out.push_back( g );
            }

            l = std::move( out );
        };

        once( gaps );
        once( edges );

        if( shortGaps )
        {
            notes.push_back( Bare( net ) + ": " + std::to_string( shortGaps ) + " gap" + ( shortGaps > 1 ? "s" : "" )
                             + " under " + N( R2( warnMm ) ) + " mm left out (short against its "
                             + N( jsRound( riseMm ) ) + " mm edge"
                             + ( hasRate ? " at " + N( *rate ) + " Gb/s" : std::string() ) + ")." );
        }

        for( const RUN_PIECE& g : gaps )
        {
            SI_FINDING f = makeFinding( "plane.gap", g.len >= errMm ? "error" : "warning", net,
                                        Bare( net ) + " runs " + N( R2( g.len ) ) + " mm on " + m.copper[g.layer].name
                                                + " with no pour under it on any layer, from " + where( g.at )
                                                + ". Its return current has no plane to follow, so the loop it makes "
                                                  "radiates and couples: move the track over the plane, or close the "
                                                  "gap (a slot cut by other tracks, the edge of the pour)." );
            f.layer = m.copper[g.layer].name;
            f.hasAt = true;
            f.at = g.at;
            f.lengthMm = R2( g.len );
            findings.push_back( f );
        }

        // one finding per layer for a net that runs along its pour's edge in many short pieces
        std::vector<std::pair<int, std::vector<RUN_PIECE>>> edgeBy;

        for( const RUN_PIECE& e : edges )
        {
            auto it = std::find_if( edgeBy.begin(), edgeBy.end(), [&]( const auto& p ) { return p.first == e.layer; } );

            if( it == edgeBy.end() )
                edgeBy.push_back( { e.layer, { e } } );
            else
                it->second.push_back( e );
        }

        for( const auto& [layer, pieces] : edgeBy )
        {
            const std::string& ln = m.copper[layer].name;

            if( pieces.size() <= 2 )
            {
                for( const RUN_PIECE& e : pieces )
                {
                    SI_FINDING f = makeFinding( "plane.edge", "warning", net,
                                                Bare( net ) + " runs " + N( R2( e.len ) ) + " mm on " + ln + " within "
                                                        + N( margin ) + " dielectric heights of the edge of its reference "
                                                                        "pour, from "
                                                        + where( e.at )
                                                        + ": the return current crowds at the edge and the impedance "
                                                          "rises. Keep the plane at least "
                                                        + N( margin ) + " h past both edges of the track." );
                    f.layer = ln;
                    f.hasAt = true;
                    f.at = e.at;
                    f.lengthMm = R2( e.len );
                    findings.push_back( f );
                }

                continue;
            }

            double           sum = 0;
            const RUN_PIECE* w = &pieces[0];

            for( const RUN_PIECE& e : pieces )
            {
                sum += e.len;

                if( e.len > w->len )
                    w = &e;
            }

            SI_FINDING f = makeFinding( "plane.edge", "warning", net,
                                        Bare( net ) + " runs " + N( R2( sum ) ) + " mm on " + ln + " in "
                                                + std::to_string( pieces.size() ) + " pieces within " + N( margin )
                                                + " dielectric heights of the edge of its reference pour (the longest, "
                                                + N( R2( w->len ) ) + " mm, from " + where( w->at )
                                                + "): the return current crowds at the edge and the impedance rises. "
                                                  "Keep the plane at least "
                                                + N( margin ) + " h past both edges of the track." );
            f.layer = ln;
            f.hasAt = true;
            f.at = w->at;
            f.lengthMm = R2( sum );
            findings.push_back( f );
        }

        for( const RUN_PIECE& fr : fars )
        {
            const std::string& ln = m.copper[fr.layer].name;
            SI_FINDING         f = makeFinding( "plane.far", "warning", net,
                                                Bare( net ) + " runs " + N( R2( fr.len ) ) + " mm on " + ln
                                                        + " with nothing on the next copper layer under it; its nearest "
                                                          "reference is "
                                                        + fr.ref + ", a layer further away, from " + where( fr.at )
                                                        + ". The impedance steps up there and the return loop grows. "
                                                          "Pour the next layer under it." );
            f.layer = ln;
            f.hasAt = true;
            f.at = fr.at;
            f.lengthMm = R2( fr.len );
            f.refs = { fr.ref };
            findings.push_back( f );
        }

        if( perforations > 2 )
        {
            findings.push_back( makeFinding( "plane.perforated", "note", net,
                                             Bare( net ) + " passes over " + std::to_string( perforations )
                                                     + " short holes in its plane (other nets' via antipads). A row of "
                                                       "them under a fast track is a slot; keep vias out from under "
                                                       "it." ) );
        }

        if( rfNet && fenceN && total - antenna > 3 && unfenced > fenceN * 0.3 )
        {
            SI_FINDING f = makeFinding( "rf.fence", "warning", net,
                                        Bare( net ) + " has no ground via within " + N( FENCE_REACH )
                                                + " mm on both sides along "
                                                + N( jsRound( 100.0 * unfenced / fenceN ) )
                                                + " % of its length, from "
                                                + ( hasUnfencedAt ? where( unfencedAt ) : std::string() )
                                                + ". An RF feed wants a via fence down both sides, tying the ground "
                                                  "beside it to the plane under it, no further apart than a twentieth "
                                                  "of a wavelength (board.fence_net(\""
                                                + Bare( net ) + "\"))." );
            f.hasAt = hasUnfencedAt;
            f.at = unfencedAt;
            f.lengthMm = R2( ( total - antenna ) * unfenced / fenceN );
            findings.push_back( f );
        }

        if( antenna > 0 )
        {
            notes.push_back( N( R2( antenna ) ) + " mm of " + Bare( net )
                             + " lies in an antenna's clear area: it is part of the antenna, which needs no plane "
                               "under it, so it is not checked." );
        }

        if( total - antenna - entry > std::max( 0.5, shortLen + 0.5 ) && refLen.empty() && gaps.empty() )
            findings.push_back( makeFinding( "plane.none", "warning", net, Bare( net ) + " has no plane under it anywhere." ) );
        else if( shortLen >= errMm && refLen.empty() && gaps.empty() )
        {
            SI_FINDING f = makeFinding( "plane.none", "warning", net,
                                        Bare( net ) + " has no plane under it outside its pads (" + N( R2( shortLen ) )
                                                + " mm in short pieces). Pour ground under it." );
            f.lengthMm = R2( shortLen );
            findings.push_back( f );
        }

        // ---- the vias: return path and stub
        double                worst = 0;
        std::optional<double> limit;

        if( o.maxStubMm > 0 )
            limit = o.maxStubMm;
        else if( hasRate )
            limit = 7.62 / *rate;

        if( limit && o.maxStubMm > 0 && hasRate )
            limit = std::min( *limit, 7.62 / *rate );

        std::vector<int> spanAll( NL );

        for( int i = 0; i < NL; i++ )
            spanAll[i] = i;

        for( int vi : vias )
        {
            const PHYS_VIA&         v = m.vias[vi];
            const std::vector<int>& span = v.layers.empty() ? spanAll : v.layers;
            const double            r = v.size / 2;

            // joinedLayers: a track of its net ending on it, a pad of its net under it, or its net's pour round it
            std::set<int> joined;

            for( int ti : tracks )
            {
                const PHYS_TRACK& t = m.tracks[ti];

                if( std::find( span.begin(), span.end(), t.li ) != span.end()
                    && distToTrack( t, v.x, v.y ) <= r + t.w / 2 + 1e-4 )
                    joined.insert( t.li );
            }

            for( int pi : list( ncPads, net ) )
            {
                const PHYS_PAD& p = m.pads[pi];

                for( int l : span )
                {
                    if( joined.count( l ) || !p.on[l] )
                        continue;

                    if( std::hypot( p.x - v.x, p.y - v.y ) < 1e-3 || InRings( m.PadRings( pi, l ), v.x, v.y ) )
                        joined.insert( l );
                }
            }

            for( int l : span )
            {
                if( joined.count( l ) || fills[l].Empty() )
                    continue;

                int hits = 0;

                for( int k = 0; k < 8; k++ )
                {
                    double a = k * M_PI / 4;

                    if( fills[l].NetAt( v.x + std::cos( a ) * ( r + 0.05 ), v.y + std::sin( a ) * ( r + 0.05 ) ) == net )
                        hits++;
                }

                if( hits >= 2 )
                    joined.insert( l );
            }

            std::vector<int> ordered;

            for( int l : span )
            {
                if( joined.count( l ) )
                    ordered.push_back( l );
            }

            PT vat = at2( v.x, v.y );

            // return path: the reference of each layer the signal is on here, a little out from the via
            if( ordered.size() >= 2 )
            {
                std::vector<REF> uniq;

                for( int l : ordered )
                {
                    std::vector<std::pair<REF, int>> votes;

                    for( int a = 0; a < 8; a++ )
                    {
                        double ang = a * M_PI / 4, rr = v.size / 2 + 0.6;
                        double x = v.x + std::cos( ang ) * rr, y = v.y + std::sin( ang ) * rr;
                        REF    rf = nearest( look( l, -1, x, y, net ), look( l, 1, x, y, net ) );

                        if( !rf.valid )
                            continue;

                        auto it = std::find_if( votes.begin(), votes.end(),
                                                [&]( const auto& e )
                                                {
                                                    return e.first.layer == rf.layer && e.first.net == rf.net;
                                                } );

                        if( it == votes.end() )
                            votes.push_back( { rf, 1 } );
                        else
                            it->second++;
                    }

                    std::stable_sort( votes.begin(), votes.end(),
                                      []( const auto& a, const auto& b ) { return a.second > b.second; } );

                    if( votes.empty() )
                        continue;

                    const REF& best = votes[0].first;
                    auto       it = std::find_if( uniq.begin(), uniq.end(),
                                                  [&]( const REF& u ) { return u.layer == best.layer && u.net == best.net; } );

                    if( it == uniq.end() )
                        uniq.push_back( best );
                }

                for( size_t i = 0; i < uniq.size(); i++ )
                {
                    for( size_t j = i + 1; j < uniq.size(); j++ )
                    {
                        const REF& a = uniq[i];
                        const REF& b = uniq[j];

                        if( a.layer == b.layer && a.net == b.net )
                            continue;

                        if( a.net == b.net )
                        {
                            if( a.layer == b.layer )
                                continue;

                            double d = viaReach( a.net, a.layer, b.layer, v.x, v.y );

                            if( d > reach )
                            {
                                SI_FINDING f = makeFinding(
                                        "return.via", "warning", net,
                                        Bare( net ) + " changes layer at " + where( vat )
                                                + " and its return current has to move from " + m.copper[a.layer].name
                                                + " to " + m.copper[b.layer].name + " (" + Bare( a.net )
                                                + "), but the nearest " + Bare( a.net ) + " via joining them is "
                                                + ( std::isfinite( d ) ? N( R2( d ) ) + " mm" : std::string( "nowhere" ) )
                                                + " away (within " + N( R2( reach ) ) + " mm wanted). Put a "
                                                + Bare( a.net ) + " via beside the signal via." );
                                f.hasAt = true;
                                f.at = vat;
                                f.refs = { refName( a ), refName( b ) };
                                findings.push_back( f );
                            }
                        }
                        else
                        {
                            CAP cap = capsBetween( a.net, b.net, v.x, v.y );

                            if( !cap.valid || cap.d > reach )
                            {
                                SI_FINDING f = makeFinding(
                                        "return.cap", "warning", net,
                                        Bare( net ) + " changes layer at " + where( vat ) + " from over "
                                                + Bare( a.net ) + " (" + m.copper[a.layer].name + ") to over "
                                                + Bare( b.net ) + " (" + m.copper[b.layer].name
                                                + "). The return current crosses between the two nets only through a "
                                                  "capacitor, and the nearest one between them is "
                                                + ( cap.valid ? cap.ref + ", " + N( R2( cap.d ) ) + " mm away"
                                                              : std::string( "nowhere" ) )
                                                + ". Add a 100 nF capacitor between " + Bare( a.net ) + " and "
                                                + Bare( b.net )
                                                + " beside the via, or keep the signal over the same net on both "
                                                  "layers." );
                                f.hasAt = true;
                                f.at = vat;
                                f.refs = { refName( a ), refName( b ) };
                                findings.push_back( f );
                            }
                        }
                    }
                }
            }

            // the stub at each end of the barrel
            const int top = span.front(), bot = span.back();

            struct STUB
            {
                double len = 0, er = 4.4, raw = 0;
                bool   drilled = false, atBest = false;
            };

            auto stubOf = [&]( bool aTop ) -> STUB
            {
                STUB s;

                if( ordered.empty() )
                    return s;

                int used = aTop ? ordered.front() : ordered.back();
                int end = aTop ? top : bot;

                if( used == end )
                    return s;

                double blen, ber;
                stack.Barrel( m.copper[used].name, m.copper[end].name, blen, ber );
                s.len = blen;
                s.er = ber;
                s.raw = blen;

                for( const PHYS_BACKDRILL& d : v.backdrills )
                {
                    if( d.start != m.copper[end].name )
                        continue;

                    int ie = m.LayerIndex( d.end );
                    s.drilled = true;

                    if( ie >= 0 )
                    {
                        int  ki = aTop ? ie + 1 : ie - 1;
                        bool keepIsUsed = ki == used;

                        if( keepIsUsed || ( aTop ? ie >= used : ie <= used ) )
                        {
                            s.len = std::min( blen, residual );
                            s.atBest = true;
                        }
                        else if( ki >= 0 && ki < NL )
                        {
                            double kl, ker;
                            stack.Barrel( m.copper[used].name, m.copper[ki].name, kl, ker );
                            s.len = std::min( blen, kl + residual );
                        }
                        else
                            s.len = std::min( blen, residual );
                    }

                    break;
                }

                return s;
            };

            STUB        st = stubOf( true ), sb = stubOf( false );
            const STUB& lng = st.len >= sb.len ? st : sb;
            std::optional<double> resGhz;

            if( lng.len > 1e-6 )
                resGhz = C_MM_NS / ( 4 * lng.len * std::sqrt( lng.er ) );

            double longest = std::max( st.len, sb.len );
            bool   ok = !limit || longest <= *limit + 1e-9;
            worst = std::max( worst, longest );

            std::vector<std::string> orderedNames;

            for( int l : ordered )
                orderedNames.push_back( m.copper[l].name );

            SI_VIA row;
            row.net = net;
            row.id = v.id;
            row.at = vat;
            row.joined = orderedNames;
            row.spanTop = m.copper[top].name;
            row.spanBottom = m.copper[bot].name;
            row.stubTopMm = R3( st.len );
            row.stubBottomMm = R3( sb.len );

            if( resGhz )
                row.resonanceGhz = R2( *resGhz );

            if( limit )
                row.limitMm = R3( *limit );

            row.backdrilled = st.drilled || sb.drilled;
            row.ok = ok;
            res.vias.push_back( row );

            if( !ok && limit )
            {
                std::vector<std::string> planned;
                bool                     best = true;

                for( bool aTop : { true, false } )
                {
                    const STUB& s = aTop ? st : sb;

                    if( s.len <= *limit + 1e-9 || s.atBest )
                        continue;

                    best = false;
                    int used = aTop ? ordered.front() : ordered.back();
                    int start = aTop ? top : bot;
                    int endL = aTop ? used - 1 : used + 1;

                    if( endL < 0 || endL >= NL )
                        continue;

                    const std::string& startN = m.copper[start].name;
                    const std::string& endN = m.copper[endL].name;
                    double             depth = stack.DrillDepth( startN, endN );
                    double             left = std::min( s.raw, residual );
                    double             size = R3( v.drill + oversize );

                    // a pour of another net on a drilled layer near the drill's edge gets cut
                    std::vector<std::string> cut;
                    int lo = aTop ? 0 : used + 1, hi = aTop ? used : NL;

                    for( int l = lo; l < hi; l++ )
                    {
                        if( fills[l].Empty() )
                            continue;

                        for( int a = 0; a < 12; a++ )
                        {
                            double             ang = a * M_PI / 6;
                            const std::string& q = fills[l].NetAt( v.x + std::cos( ang ) * ( size / 2 + 0.15 ),
                                                                   v.y + std::sin( ang ) * ( size / 2 + 0.15 ) );

                            if( !q.empty() && q != net )
                            {
                                cut.push_back( m.copper[l].name + " " + Bare( q ) );
                                break;
                            }
                        }
                    }

                    std::vector<std::string> warn;

                    if( !cut.empty() )
                    {
                        std::string c;

                        for( const std::string& x : cut )
                            c += ( c.empty() ? "" : ", " ) + x;

                        warn.push_back( "the " + N( size ) + " mm drill comes within 0.15 mm of " + c
                                        + ": widen the antipad there (the pour's clearance round the via) so the drill "
                                          "cuts nothing but the barrel" );
                    }

                    if( left > *limit + 1e-9 )
                    {
                        warn.push_back( "even backdrilled, about " + N( R2( left ) ) + " mm is left, still over "
                                        + N( R2( *limit ) ) + " mm: a blind via or routing on the far layer is the cure" );
                    }

                    SI_BACKDRILL_PLAN p;
                    p.net = net;
                    p.at = vat;
                    p.id = v.id;
                    p.key = startN == m.copper[0].name ? "backdrill" : "tertiary_drill";
                    p.start = startN;
                    p.end = endN;
                    p.mustNotCut = m.copper[used].name;
                    p.size = size;
                    p.stubBeforeMm = R3( s.len );
                    p.stubAfterMm = R3( left );
                    p.depthMm = R3( depth );

                    for( size_t q = 0; q < warn.size(); q++ )
                        p.warning += ( q ? "; " : "" ) + warn[q];

                    res.backdrill.push_back( p );
                    planned.push_back( "from " + startN + " through " + endN );
                }

                std::string joinedText, plannedText;

                for( size_t q = 0; q < orderedNames.size(); q++ )
                    joinedText += ( q ? " and " : "" ) + orderedNames[q];

                for( size_t q = 0; q < planned.size(); q++ )
                    plannedText += ( q ? " and " : "" ) + planned[q];

                std::string allows = hasRate ? "a " + N( *rate ) + " Gb/s line allows" : std::string( "allowed" );
                SI_FINDING  f = makeFinding(
                        "via.stub", best ? "warning" : "error", net,
                        best ? Bare( net ) + "'s via at " + where( vat ) + " is backdrilled as close to " + joinedText
                                       + " as it can be and still leaves about " + N( R2( longest ) ) + " mm, over the "
                                       + N( R2( *limit ) ) + " mm " + allows
                                       + ". Use a blind via, or route it on the layers at the far end of the barrel."
                             : Bare( net ) + "'s via at " + where( vat ) + " is joined on " + joinedText
                                       + " and leaves a " + N( R2( longest ) ) + " mm stub"
                                       + ( resGhz ? " (it resonates at " + N( R2( *resGhz ) ) + " GHz)" : std::string() )
                                       + ", more than the " + N( R2( *limit ) ) + " mm " + allows + ". Backdrill it "
                                       + plannedText
                                       + " (board.backdrill(), the set_backdrill edit), use a blind via, or route it "
                                         "on the layers at the far end of the barrel." );
                f.hasAt = true;
                f.at = vat;
                f.lengthMm = R3( longest );
                findings.push_back( f );
            }
        }

        SI_NET row;
        row.net = Bare( net );
        row.kind = kind;
        row.iface = iface;

        if( rate )
            row.rateGbps = *rate;

        row.lengthMm = R2( total );

        for( int ti : tracks )
        {
            const std::string& ln = m.copper[m.tracks[ti].li].name;

            if( std::find( row.layers.begin(), row.layers.end(), ln ) == row.layers.end() )
                row.layers.push_back( ln );
        }

        for( const auto& [k, v] : refLen )
            row.reference.emplace_back( k, R2( v ) );

        row.solidPct = total - antenna > 0 ? jsRound( 1000 * solid / ( total - antenna ) ) / 10 : 0;
        row.gapMm = R2( gap );
        row.edgeMm = R2( edge );
        row.farMm = R2( far );
        row.splits = splits;
        row.vias = (int) vias.size();

        if( antenna > 0 )
            row.antennaMm = R2( antenna );

        if( !vias.empty() )
            row.worstStubMm = R3( worst );

        if( limit )
            row.maxStubMm = R3( *limit );

        res.nets.push_back( row );
    }

    if( nets.empty() )
    {
        notes.push_back( !o.nets.empty() ? "None of those nets has tracks."
                                         : "The board has no fast nets by name (RF feeds, differential pairs, clocks, "
                                           "controlled impedance or a known fast interface). Pass nets (or scope "
                                           "\"all\") to check others." );
    }

    res.ok = std::none_of( findings.begin(), findings.end(), []( const SI_FINDING& f ) { return f.level == "error"; } );
    res.stackup = m.stack.text;
    res.marginH = margin;
    res.returnViaMm = reach;
    res.stepMm = step;
    res.stubRule = "a via stub is kept under 7.62 mm / line rate in Gb/s (300 mil per Gb/s, Bogatin), or max_stub_mm";
    return res;
}


std::vector<std::string> SiSummary( const SI_RESULT& r )
{
    std::vector<std::string> out;
    auto                     count = [&]( const char* rule, bool errorsOnly = false )
    {
        int n = 0;

        for( const SI_FINDING& f : r.findings )
        {
            if( f.rule == rule && ( !errorsOnly || f.level == "error" ) )
                n++;
        }

        return n;
    };

    size_t n = r.nets.size();

    if( !n )
        return { "No fast nets were checked." };

    double solid = 0, total = 0;

    for( const SI_NET& x : r.nets )
    {
        solid += x.lengthMm * x.solidPct / 100;
        total += x.lengthMm;
    }

    out.push_back( std::to_string( n ) + " net" + ( n > 1 ? "s" : "" ) + ", " + Num( R2( total ) )
                   + " mm of track: " + Num( total > 0 ? jsRound( 100 * solid / total ) : 0 )
                   + " % over a solid reference plane on the next layer." );

    int sp = count( "plane.split", true ), gp = count( "plane.gap" );
    int rv = count( "return.via" ) + count( "return.cap" ), vs = count( "via.stub" );

    if( sp )
        out.push_back( std::to_string( sp ) + " split crossing" + ( sp > 1 ? "s" : "" ) + " with no stitching capacitor." );

    if( gp )
        out.push_back( std::to_string( gp ) + " run" + ( gp > 1 ? "s" : "" ) + " over a gap in the plane." );

    if( rv )
        out.push_back( std::to_string( rv ) + " layer change" + ( rv > 1 ? "s" : "" )
                       + " without a return via or capacitor near it." );

    if( vs )
    {
        size_t b = r.backdrill.size();
        out.push_back( std::to_string( vs ) + " via" + ( vs > 1 ? "s" : "" ) + " with a stub too long for the line rate; "
                       + std::to_string( b ) + " backdrill" + ( b > 1 ? "s" : "" ) + " planned." );
    }

    if( !sp && !gp && !rv && !vs )
        out.push_back( "No split crossings, gaps, missing return vias or long stubs." );

    return out;
}

} // namespace ANALYSIS
