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

#include "si_topology.h"
#include "si_common.h"

#include <algorithm>
#include <cmath>
#include <deque>
#include <functional>
#include <map>
#include <unordered_map>

namespace ANALYSIS
{

static constexpr double C_MM_S = 299792458e3;
static constexpr double RHO_CU = 1.7241e-8;

// ---------------------------------------------------------------- the stackup (router/impedance.ts)

STACKUP StackupOf( const PHYSICS& m )
{
    STACKUP out;

    if( !m.stack.assumed )
    {
        // the dielectrics of one stackup item (its sublayers) join, their er weighted by thickness, the loss
        // tangent the first one's (as the web editor reads the file)
        std::vector<STACK_ITEM> items = StackItems( m.stack );
        std::map<std::string, double> firstTand;

        for( const DIEL_LAYER& d : m.stack.diel )
            firstTand.emplace( std::to_string( d.z ), d.tand );

        for( const STACK_ITEM& it : items )
        {
            STACKUP_LAYER l;
            l.name = it.name;
            l.copper = it.cu;
            l.thickness = it.cu ? ( it.t > 0 ? it.t : 0.035 ) : it.t;
            l.er = it.cu ? 1 : it.er;

            if( !it.cu )
            {
                for( const DIEL_LAYER& d : m.stack.diel )
                {
                    if( std::abs( d.z - it.z ) < 1e-9 )
                    {
                        l.tand = d.tand;
                        break;
                    }
                }
            }

            out.layers.push_back( l );
        }

        int cu = 0;

        for( const STACKUP_LAYER& l : out.layers )
            cu += l.copper;

        if( cu >= 2 )
            return out;

        out.layers.clear();
    }

    // the usual build for the number of copper layers and the board thickness (FR4; 4 layers and up: 0.2 mm
    // prepreg under the outer layers)
    double total = m.thickness > 0 ? m.thickness : 1.6;
    std::vector<std::string> names;

    for( const CU_LAYER& c : m.copper )
        names.push_back( c.name );

    if( names.size() < 2 )
        names = { "F.Cu", "B.Cu" };

    int    n = std::max<int>( 2, (int) m.copper.size() );
    double t = 0.035;
    int    gaps = n - 1;
    double pre = n > 2 ? std::min( 0.2, ( total - n * t ) / gaps ) : 0;
    double core = n > 2 ? std::max( 0.1, ( total - n * t - 2 * pre ) / std::max( 1, gaps - 2 ) ) : total - 2 * t;

    for( size_t i = 0; i < names.size(); i++ )
    {
        out.layers.push_back( { names[i], true, t, 1, 0.02 } );

        if( (int) i < n - 1 )
        {
            bool outer = n > 2 && ( i == 0 || (int) i == n - 2 );
            out.layers.push_back( { "dielectric " + std::to_string( i + 1 ), false, outer ? pre : core,
                                    outer ? 4.4 : 4.5, 0.02 } );
        }
    }

    out.assumed = true;
    return out;
}


std::optional<TRACE> TraceOn( const STACKUP& s, const std::string& layer )
{
    const auto& L = s.layers;
    int         i = -1;

    for( size_t k = 0; k < L.size(); k++ )
    {
        if( L[k].copper && L[k].name == layer )
        {
            i = (int) k;
            break;
        }
    }

    if( i < 0 )
        return std::nullopt;

    struct REACH
    {
        double      h, er;
        std::string name;
    };

    auto reach = [&]( int dir ) -> std::optional<REACH>
    {
        double h = 0, er = 0;

        for( int j = i + dir; j >= 0 && j < (int) L.size(); j += dir )
        {
            if( L[j].copper )
                return REACH{ h, h ? er / h : 4.5, L[j].name };

            h += L[j].thickness;
            er += L[j].thickness * L[j].er;
        }

        return std::nullopt;
    };

    std::optional<REACH> up = reach( -1 ), down = reach( 1 );
    double               t = L[i].thickness;
    TRACE                tr;
    tr.layer = layer;
    tr.t = t;

    if( up && down )
    {
        tr.stripline = true;
        tr.h = std::min( up->h, down->h );
        tr.b = up->h + down->h + t;
        tr.er = ( up->er * up->h + down->er * down->h ) / ( up->h + down->h );
        tr.reference = { up->name, down->name };
        return tr;
    }

    std::optional<REACH> one = up ? up : down;

    if( !one )
        return std::nullopt;

    tr.h = one->h;
    tr.b = one->h;
    tr.er = one->er;
    tr.reference = { one->name };
    return tr;
}


double Z0( const TRACE& tr, double w )
{
    if( tr.stripline )
        return 60 / std::sqrt( tr.er ) * std::log( 4 * tr.b / ( 0.67 * M_PI * ( 0.8 * w + tr.t ) ) );

    double h = tr.h, t = tr.t;
    double we = t > 0 ? w + t / M_PI * ( 1 + std::log( w / h > 1 / ( 2 * M_PI ) ? 2 * h / t : 4 * M_PI * w / t ) ) : w;
    double u = we / h;
    double ee = ( tr.er + 1 ) / 2
                + ( tr.er - 1 ) / 2 * ( 1 / std::sqrt( 1 + 12 / u ) + ( u < 1 ? 0.04 * ( 1 - u ) * ( 1 - u ) : 0 ) );
    return u <= 1 ? 60 / std::sqrt( ee ) * std::log( 8 / u + u / 4 )
                  : 120 * M_PI / ( std::sqrt( ee ) * ( u + 1.393 + 0.667 * std::log( u + 1.444 ) ) );
}


double Zdiff( const TRACE& tr, double w, double s )
{
    return tr.stripline ? 2 * Z0( tr, w ) * ( 1 - 0.347 * std::exp( -2.9 * s / tr.b ) )
                        : 2 * Z0( tr, w ) * ( 1 - 0.48 * std::exp( -0.96 * s / tr.h ) );
}


const TSTACK::CU* TSTACK::Cu( const std::string& aName ) const
{
    for( const CU& c : cu )
        if( c.name == aName )
            return &c;

    return nullptr;
}


void TSTACK::Between( const std::string& a, const std::string& b, double& h, double& er ) const
{
    const CU* ca = Cu( a );
    const CU* cb = Cu( b );
    h = 0;
    er = 4.4;

    if( !ca || !cb )
        return;

    const CU* top = ca->z <= cb->z ? ca : cb;
    const CU* bot = ca->z <= cb->z ? cb : ca;
    double    e = 0;

    for( const DIEL& d : diel )
    {
        if( d.z >= top->z + top->t - 1e-9 && d.z + d.t <= bot->z + 1e-9 )
        {
            h += d.t;
            e += d.t * d.er;
        }
    }

    er = h > 0 ? e / h : 4.4;
}


TSTACK BoardStack( const STACKUP& st )
{
    TSTACK s;
    double z = 0;
    s.assumed = st.assumed;

    for( const STACKUP_LAYER& l : st.layers )
    {
        if( l.copper )
        {
            s.cu.push_back( { l.name, l.thickness > 0 ? l.thickness : 0.035, z } );
            z += s.cu.back().t;
        }
        else
        {
            s.diel.push_back( { l.name, l.thickness, l.er ? l.er : 4.4, z, l.tand } );
            z += l.thickness;
        }
    }

    return s;
}

// ---------------------------------------------------------------- values and names

std::optional<double> ParseValue( const std::string& aRaw, char kind )
{
    std::string s;

    for( size_t i = 0; i < aRaw.size(); i++ )
    {
        unsigned char c = aRaw[i];

        if( std::isspace( c ) )
            continue;

        // µ (C2 B5) and μ (CE BC): u
        if( ( c == 0xC2 && i + 1 < aRaw.size() && (unsigned char) aRaw[i + 1] == 0xB5 )
            || ( c == 0xCE && i + 1 < aRaw.size() && (unsigned char) aRaw[i + 1] == 0xBC ) )
        {
            s += 'u';
            i++;
            continue;
        }

        s += (char) c;
    }

    if( s.empty() || Rx( s, R"(^(dnp|dnf|nc|n\/?a|nf)$)" ) )
        return std::nullopt;

    auto mult = []( const std::string& u ) -> double
    {
        static const std::map<std::string, double> M = { { "f", 1e-15 }, { "p", 1e-12 }, { "n", 1e-9 },
                                                          { "u", 1e-6 },  { "m", 1e-3 },  { "k", 1e3 },
                                                          { "K", 1e3 },   { "M", 1e6 },   { "G", 1e9 },
                                                          { "R", 1 },     { "r", 1 },     { "", 1 } };
        auto it = M.find( u );
        return it == M.end() ? 1 : it->second;
    };

    std::vector<std::string> m = RxMatch( s, R"(^(\d+)([fpnumkKMGRr])(\d+))", false );

    if( !m.empty() )
        return std::stod( m[1] + "." + m[3] ) * mult( m[2] );

    m = RxMatch( s, R"(^(\d*\.?\d+(?:[eE][-+]?\d+)?)([fpnumkKMGRr]?))", false );

    if( m.empty() )
        return std::nullopt;

    double      v = std::stod( m[1] );
    std::string unit = m[2];

    if( unit == "M" && kind != 'R' )
        unit = "m";

    v *= mult( unit );
    return std::isfinite( v ) ? std::optional<double>( v ) : std::nullopt;
}


std::optional<double> PartValue( const std::string& raw, char kind )
{
    std::string trimmed = raw;
    trimmed.erase( 0, trimmed.find_first_not_of( " \t\r\n" ) );

    std::optional<double> whole = ParseValue( raw, kind );

    if( whole && !Rx( trimmed, R"(^[RCL]\d{4})" ) )
        return whole;

    // the tokens of a part number: a package, a tolerance or a rating is not the value
    std::string tok;
    auto        flush = [&]() -> std::optional<double>
    {
        std::string t = tok;
        tok.clear();

        if( t.empty() || Rx( t, R"(^[RCL]\d{4}$|^\d{4}$|%$|^\d*\.?\d+(W|V|PPM)$)" ) )
            return std::nullopt;

        std::optional<double> v = ParseValue( t, kind );

        if( v && Rx( t, R"(\d)" ) )
            return v;

        return std::nullopt;
    };

    for( char c : raw )
    {
        if( c == '_' || c == ',' || c == ';' || c == '/' || std::isspace( (unsigned char) c ) )
        {
            if( std::optional<double> v = flush() )
                return v;
        }
        else
        {
            tok += c;
        }
    }

    return flush();
}


std::optional<PAIR_NAME> PairName( const std::string& net )
{
    std::vector<std::string> m = RxMatch( net, R"(^(.*?)(\+|-|_P|_N|DP|DM|P|N)(\)?)$)", false );

    if( m.empty() || m[1].empty() || IsSupply( net ) || Rx( m[1], R"((^|[\/_(])V$)" ) )
        return std::nullopt;

    const std::string& t = m[2];

    if( ( t == "P" || t == "N" ) && !Rx( m[1], "[A-Z0-9]$", false ) )
        return std::nullopt;

    PAIR_NAME p;
    p.base = m[1] + ( t.size() == 2 && t[0] == 'D' ? "D" : "" ) + "~" + m[3];
    p.pol = t == "+" || t == "_P" || t == "DP" || t == "P" ? 1 : -1;
    return p;
}


/// Every net name on the board: the tracks' first, then the pads' (in the order the web editor meets them).
static std::vector<std::string> netNames( const PHYSICS& m )
{
    std::vector<std::string> out;
    std::set<std::string>    seen;

    for( const PHYS_TRACK& t : m.tracks )
        if( seen.insert( t.net ).second )
            out.push_back( t.net );

    for( const PHYS_FP& f : m.footprints )
        for( int pi : f.pads )
            if( seen.insert( m.pads[pi].net ).second )
                out.push_back( m.pads[pi].net );

    return out;
}


std::string PartnerNet( const PHYSICS& m, const std::string& net )
{
    std::optional<PAIR_NAME> p = PairName( net );

    if( !p )
        return "";

    for( const std::string& n : netNames( m ) )
    {
        if( n == net )
            continue;

        std::optional<PAIR_NAME> q = PairName( n );

        if( q && q->base == p->base && q->pol != p->pol )
            return n;
    }

    return "";
}

// ---------------------------------------------------------------- parts

static const char* PROTECT =
        R"(ESD|TVS|USBLC|PRTR|TPD\d|SRV05|IP42\d\d|RCLAMP|PESD|SP05|ESDA|NUP\d|SMF\d|SMBJ|SMAJ|D3V3|CDSOT)";

PIN_ROLE RoleOf( const PHYS_FP& f )
{
    std::string vl = f.value + " " + f.lib;

    if( Rx( f.ref, R"(^TP\d)" ) )
        return PIN_ROLE::TEST;

    if( Rx( f.ref, R"(^SW\d)" ) )
        return PIN_ROLE::SWITCH;

    if( Rx( f.ref, R"(^(X|Y)\d)" ) && !Rx( vl, R"(OSC|TCXO|XO\b|SIT\d|DSC\d)" ) )
        return PIN_ROLE::CRYSTAL;

    if( Rx( vl, PROTECT ) )
        return PIN_ROLE::PROTECT;

    if( Rx( f.ref, R"(^(J|P|CN|CON|USB)\d)" ) )
        return PIN_ROLE::CONNECTOR;

    return PIN_ROLE::CHIP;
}


/// The pads of a part with copper and a number (the two of a two-pin part).
static std::vector<int> numberedPads( const PHYSICS& m, const PHYS_FP& f )
{
    std::vector<int> out;

    for( int pi : f.pads )
        if( !m.pads[pi].number.empty() )
            out.push_back( pi );

    return out;
}


static bool isPassive2( const PHYSICS& m, const PHYS_FP& f )
{
    return Rx( f.ref, R"(^(R|C|L|FB|JP|SJ|NT|RN)\d)" ) && numberedPads( m, f ).size() == 2;
}


static bool isChip( const PHYSICS& m, const PHYS_FP& f )
{
    return Rx( f.ref, R"(^(U|IC|M|MOD|Q|J|P|CN|X|CON|USB|SW|TP)\d)" ) && !isPassive2( m, f );
}


double ViaZ( double drill, double size, double er )
{
    double anti = size + 0.3;
    return std::max( 15.0, ( 60 / std::sqrt( er ) ) * std::log( anti / std::max( 0.05, drill ) ) );
}


static double eeffOf( const std::optional<TRACE>& tr, double w )
{
    if( !tr )
        return 3.4;

    if( tr->stripline )
        return tr->er;

    double u = w / std::max( tr->h, 1e-3 );
    return ( tr->er + 1 ) / 2 + ( tr->er - 1 ) / 2 / std::sqrt( 1 + 12 / u );
}


/// A supply rail by name, also with dashes or dots in it (VTT_DDR4-PS), and P1V2 / P3V3.
static bool railName( const std::string& n )
{
    std::string u = n;

    for( char& c : u )
        if( c == '-' || c == '.' )
            c = '_';

    return IsSupply( n ) || IsSupply( u ) || Rx( n, R"(^\/?(.*\/)?P\d+V\d*(_\w+)?$)" );
}


static std::string padName( const PHYSICS& m, int pi )
{
    return m.footprints[m.pads[pi].fp].ref + "." + m.pads[pi].number;
}


void ChainNets( const PHYSICS& m, const std::string& net, std::vector<std::string>& nets, std::vector<int>& series,
                int hops )
{
    // a net that many two-pin parts land on is a rail (a termination or pull-up rail) whatever its name
    std::map<std::string, int> fan;

    for( const PHYS_FP& f : m.footprints )
        if( isPassive2( m, f ) )
            for( int pi : f.pads )
                if( !m.pads[pi].net.empty() )
                    fan[m.pads[pi].net]++;

    // never across a termination into the other half of a pair (CK_P - 36R - C - 36R - CK_N)
    std::string           partner = PartnerNet( m, net );
    std::set<std::string> seen = { net };

    if( !partner.empty() )
        seen.insert( partner );

    nets = { net };
    series.clear();
    std::vector<std::string> frontier = { net };

    for( int h = 0; h < hops && !frontier.empty(); h++ )
    {
        std::vector<std::string> next;

        for( size_t fi = 0; fi < m.footprints.size(); fi++ )
        {
            const PHYS_FP& f = m.footprints[fi];

            if( !isPassive2( m, f ) || f.dnp
                || std::find( series.begin(), series.end(), (int) fi ) != series.end() )
                continue;

            // a series part is a link, a ferrite, an AC coupling capacitor or a low resistor (a termination, up to
            // 120 ohm): a pull-up or an RC filter's 10 k is not where the signal goes on
            if( Rx( f.ref, "^R" ) && !Rx( f.ref, "^RN" ) )
            {
                std::optional<double> v = PartValue( f.value, 'R' );

                if( v && *v > 120 )
                    continue;
            }

            if( Rx( f.ref, "^C" ) )
            {
                std::optional<double> v = PartValue( f.value, 'C' );

                if( v && *v < 1e-9 )
                    continue;
            }

            std::vector<int> ps = numberedPads( m, f );

            if( ps.size() < 2 )
                continue;

            int a = ps[0], b = ps[1];

            for( auto [x, y] : { std::pair<int, int>{ a, b }, std::pair<int, int>{ b, a } } )
            {
                const std::string& xn = m.pads[x].net;
                const std::string& yn = m.pads[y].net;

                if( std::find( frontier.begin(), frontier.end(), xn ) == frontier.end() || yn.empty()
                    || seen.count( yn ) || IsGround( yn ) || railName( yn ) || ( fan.count( yn ) ? fan[yn] : 0 ) > 6
                    || Rx( yn, R"(^\/?unconnected-)" ) )
                    continue;

                series.push_back( (int) fi );
                seen.insert( yn );
                nets.push_back( yn );
                next.push_back( yn );
            }
        }

        frontier = next;
    }
}

// ---------------------------------------------------------------- the net as lines

namespace
{

struct PT3
{
    double      x, y;
    std::string layer;
};


struct UF
{
    std::vector<int> p;

    int add()
    {
        p.push_back( (int) p.size() );
        return (int) p.size() - 1;
    }

    int find( int i )
    {
        while( p[i] != i )
        {
            p[i] = p[p[i]];
            i = p[i];
        }

        return i;
    }

    void join( int a, int b )
    {
        int x = find( a ), y = find( b );

        if( x != y )
            p[y] = x;
    }
};


bool inRings( const RINGS& rs, double x, double y )
{
    int n = 0;

    for( const RING& r : rs )
        if( InsideRing( r, x, y ) )
            n++;

    return n % 2 == 1;
}


void simplify( TOPOLOGY& t )
{
    // track segments that run on with the same impedance through a bend are one line
    for( int pass = 0; pass < 4; pass++ )
    {
        std::vector<int>                   order;
        std::unordered_map<int, std::vector<int>> deg;

        for( size_t i = 0; i < t.edges.size(); i++ )
        {
            for( int n : { t.edges[i].a, t.edges[i].b } )
            {
                if( !deg.count( n ) )
                    order.push_back( n );

                deg[n].push_back( (int) i );
            }
        }

        std::set<int> busy;

        for( const TPIN& p : t.pins )
            busy.insert( p.node );

        for( const TLOAD& l : t.loads )
            busy.insert( l.node );

        std::set<int> gone;
        int           merged = 0;

        for( int n : order )
        {
            const std::vector<int>& list = deg[n];

            if( list.size() != 2 || busy.count( n ) || t.nodes[n].pad >= 0 || t.nodes[n].via >= 0 )
                continue;

            int i = list[0], j = list[1];

            if( gone.count( i ) || gone.count( j ) )
                continue;

            const TEDGE& p = t.edges[i];
            const TEDGE& q = t.edges[j];

            if( p.series || q.series || p.what != "track" || q.what != "track" || p.layer != q.layer
                || std::abs( p.z0 - q.z0 ) > 0.01 * p.z0 )
                continue;

            int a = p.a == n ? p.b : p.a, b = q.a == n ? q.b : q.a;

            if( a == b )
                continue;

            TEDGE e = p;
            e.a = a;
            e.b = b;
            e.td = p.td + q.td;
            e.rdc = p.rdc + q.rdc;
            e.len = p.len + q.len;
            t.edges[i] = e;
            gone.insert( j );
            merged++;
        }

        if( !merged )
            break;

        std::vector<TEDGE> keep;

        for( size_t i = 0; i < t.edges.size(); i++ )
            if( !gone.count( (int) i ) )
                keep.push_back( t.edges[i] );

        t.edges = keep;
    }
}

} // namespace


TOPOLOGY NetTopology( const PHYSICS& m, std::string net, bool follow )
{
    {
        std::vector<std::string> all = netNames( m );

        if( std::find( all.begin(), all.end(), net ) == all.end() )
        {
            std::string want = Upper( Bare( net ) );
            std::string alt;

            // the pads' nets first, then the tracks' (as the web editor lists them)
            std::vector<std::string> order;
            std::set<std::string>    seen;

            for( const PHYS_FP& f : m.footprints )
                for( int pi : f.pads )
                    if( seen.insert( m.pads[pi].net ).second )
                        order.push_back( m.pads[pi].net );

            for( const PHYS_TRACK& t : m.tracks )
                if( seen.insert( t.net ).second )
                    order.push_back( t.net );

            for( const std::string& n : order )
            {
                if( Upper( Bare( n ) ) == want )
                {
                    alt = n;
                    break;
                }
            }

            if( alt.empty() )
                throw TOPOLOGY_ERROR( "There is no net " + net + " on the board." );

            net = alt;
        }
    }

    TOPOLOGY topo;
    topo.stackup = StackupOf( m );
    topo.stack = BoardStack( topo.stackup );
    const TSTACK& stack = topo.stack;

    std::vector<std::string> nets;
    std::vector<int>         series;

    if( follow )
        ChainNets( m, net, nets, series );
    else
        nets = { net };

    std::set<std::string>     netSet( nets.begin(), nets.end() );
    std::vector<std::string>& notes = topo.notes;
    UF                        uf;
    std::vector<PT3>          pts;

    auto point = [&]( double x, double y, const std::string& layer )
    {
        pts.push_back( { x, y, layer } );
        return uf.add();
    };

    auto layerName = [&]( int li ) { return m.copper[li].name; };

    // pads: one point each (a through-hole pad joins every layer it is on)
    std::vector<std::pair<int, int>> padPt;   // pad, point
    std::map<int, int>               padPtOf;
    std::vector<int>                 padsOn;

    for( const PHYS_FP& f : m.footprints )
    {
        for( int pi : f.pads )
        {
            if( netSet.count( m.pads[pi].net ) )
            {
                padsOn.push_back( pi );
                int pt = point( m.pads[pi].x, m.pads[pi].y, "*" );
                padPt.push_back( { pi, pt } );
                padPtOf[pi] = pt;
            }
        }
    }

    // vias: a point per layer it spans
    std::vector<std::pair<int, std::vector<int>>> viaPts;
    std::map<int, int>                            viaIdx;

    for( size_t vi = 0; vi < m.vias.size(); vi++ )
    {
        const PHYS_VIA& v = m.vias[vi];

        if( !netSet.count( v.net ) )
            continue;

        std::vector<int> list;

        for( int li : v.layers )
            list.push_back( point( v.x, v.y, layerName( li ) ) );

        viaIdx[(int) vi] = (int) viaPts.size();
        viaPts.push_back( { (int) vi, list } );
    }

    // tracks: their two ends
    std::vector<int> tracks;

    for( size_t ti = 0; ti < m.tracks.size(); ti++ )
        if( !m.tracks[ti].net.empty() && netSet.count( m.tracks[ti].net ) )
            tracks.push_back( (int) ti );

    std::vector<std::array<int, 2>> ends;

    for( int ti : tracks )
    {
        const PHYS_TRACK& t = m.tracks[ti];
        int               a = point( t.x1, t.y1, layerName( t.li ) );
        int               b = point( t.x2, t.y2, layerName( t.li ) );
        ends.push_back( { a, b } );
    }

    auto endXY = [&]( const PHYS_TRACK& t, int k ) { return k == 0 ? PT{ t.x1, t.y1 } : PT{ t.x2, t.y2 }; };

    // a track end on a pad (inside its copper on that layer), on a via, or on another track's end
    for( size_t i = 0; i < tracks.size(); i++ )
    {
        const PHYS_TRACK& t = m.tracks[tracks[i]];

        for( int k : { 0, 1 } )
        {
            PT  e = endXY( t, k );
            int id = ends[i][k];

            for( int pi : padsOn )
            {
                const PHYS_PAD& p = m.pads[pi];

                if( p.net == t.net && p.on[t.li]
                    && ( std::hypot( p.x - e.x, p.y - e.y ) < 0.01 || inRings( m.PadRings( pi, t.li ), e.x, e.y ) ) )
                    uf.join( padPtOf[pi], id );
            }

            for( auto& [vi, list] : viaPts )
            {
                const PHYS_VIA& v = m.vias[vi];

                if( v.net != t.net )
                    continue;

                auto it = std::find( v.layers.begin(), v.layers.end(), t.li );

                if( it != v.layers.end() && std::hypot( v.x - e.x, v.y - e.y ) <= v.size / 2 + 1e-3 )
                    uf.join( list[it - v.layers.begin()], id );
            }
        }
    }

    // track ends that meet (on one layer)
    auto cellKey = []( long long cx, long long cy ) { return std::make_pair( cx, cy ); };
    std::map<std::pair<long long, long long>, std::vector<int>> grid;

    for( size_t i = 0; i < tracks.size(); i++ )
    {
        const PHYS_TRACK& t = m.tracks[tracks[i]];

        for( int k : { 0, 1 } )
        {
            PT e = endXY( t, k );
            grid[cellKey( (long long) JsRound( e.x / 0.05 ), (long long) JsRound( e.y / 0.05 ) )].push_back(
                    ends[i][k] );
        }
    }

    for( size_t i = 0; i < tracks.size(); i++ )
    {
        const PHYS_TRACK& t = m.tracks[tracks[i]];
        std::string       tl = layerName( t.li );

        for( int k : { 0, 1 } )
        {
            int       id = ends[i][k];
            PT        e = endXY( t, k );
            long long cx = (long long) JsRound( e.x / 0.05 ), cy = (long long) JsRound( e.y / 0.05 );

            for( int dx = -1; dx <= 1; dx++ )
            {
                for( int dy = -1; dy <= 1; dy++ )
                {
                    auto it = grid.find( cellKey( cx + dx, cy + dy ) );

                    if( it == grid.end() )
                        continue;

                    for( int o2 : it->second )
                    {
                        if( o2 == id )
                            continue;

                        const PT3& q = pts[o2];

                        if( q.layer == tl && std::hypot( q.x - e.x, q.y - e.y ) < std::min( t.w / 2, 0.02 ) + 1e-3 )
                            uf.join( id, o2 );
                    }
                }
            }
        }
    }

    // a track end landing on the middle of another track (a T), a via sitting on a track's middle, or a track
    // running on through a pad of its net: that track is cut there and joined to it
    struct CUT
    {
        double u;
        int    pt;
    };

    std::vector<int>                cutOrder;
    std::map<int, std::vector<CUT>> cuts;

    auto cutAt = [&]( int j, double u, int join )
    {
        const PHYS_TRACK& o2 = m.tracks[tracks[j]];
        double            qx, qy, dx, dy;
        TrackAt( o2, u, qx, qy, dx, dy );
        int pt = point( qx, qy, layerName( o2.li ) );
        uf.join( pt, join );

        if( !cuts.count( j ) )
            cutOrder.push_back( j );

        cuts[j].push_back( { u, pt } );
    };

    auto inside = [&]( const PHYS_TRACK& t, double u )
    {
        double L = TrackLength( t );
        return u * L > 1e-3 && ( 1 - u ) * L > 1e-3;
    };

    for( size_t i = 0; i < tracks.size(); i++ )
    {
        const PHYS_TRACK& t = m.tracks[tracks[i]];

        for( int k : { 0, 1 } )
        {
            int id = ends[i][k];
            PT  e = endXY( t, k );

            for( size_t j = 0; j < tracks.size(); j++ )
            {
                const PHYS_TRACK& o2 = m.tracks[tracks[j]];

                if( j == i || o2.li != t.li || o2.net != t.net )
                    continue;

                double u, d;
                PT     p;
                o2.Nearest( e.x, e.y, u, p, d );

                if( d > o2.w / 2 + 1e-3 || !inside( o2, u ) )
                    continue;

                cutAt( (int) j, u, id );
            }
        }
    }

    for( size_t j = 0; j < tracks.size(); j++ )
    {
        const PHYS_TRACK& t = m.tracks[tracks[j]];

        for( auto& [vi, list] : viaPts )
        {
            const PHYS_VIA& v = m.vias[vi];

            if( v.net != t.net )
                continue;

            auto it = std::find( v.layers.begin(), v.layers.end(), t.li );

            if( it == v.layers.end() )
                continue;

            double u, d;
            PT     p;
            t.Nearest( v.x, v.y, u, p, d );

            if( d > v.size / 2 + 1e-3 || !inside( t, u ) )
                continue;

            cutAt( (int) j, u, list[it - v.layers.begin()] );
        }

        for( int pi : padsOn )
        {
            const PHYS_PAD& p = m.pads[pi];

            if( p.net != t.net || !p.on[t.li] )
                continue;

            double u, d;
            PT     q;
            t.Nearest( p.x, p.y, u, q, d );

            if( !inside( t, u ) )
                continue;

            if( d > 0.01 && !inRings( m.PadRings( pi, t.li ), q.x, q.y ) )
                continue;

            cutAt( (int) j, u, padPtOf[pi] );
        }
    }

    auto byU = []( const CUT& p, const CUT& q ) { return p.u < q.u; };

    // cuts at one place along a track are one point
    for( int j : cutOrder )
    {
        std::vector<CUT>& l = cuts[j];
        double            L = TrackLength( m.tracks[tracks[j]] );
        std::stable_sort( l.begin(), l.end(), byU );

        for( size_t a = 1; a < l.size(); a++ )
            if( ( l[a].u - l[a - 1].u ) * L < 1e-3 )
                uf.join( l[a].pt, l[a - 1].pt );
    }

    // the nodes: one per joined set of points
    std::map<int, int>  nodeOf;
    std::vector<TNODE>& nodes = topo.nodes;

    auto nodeAt = [&]( int pt )
    {
        int  r = uf.find( pt );
        auto it = nodeOf.find( r );
        int  n;

        if( it == nodeOf.end() )
        {
            n = (int) nodes.size();
            TNODE nd;
            nd.id = n;
            nd.x = pts[r].x;
            nd.y = pts[r].y;
            nodes.push_back( nd );
            nodeOf[r] = n;
        }
        else
        {
            n = it->second;
        }

        TNODE&     nd = nodes[n];
        const PT3& p = pts[pt];

        if( p.layer != "*" && std::find( nd.layers.begin(), nd.layers.end(), p.layer ) == nd.layers.end() )
            nd.layers.push_back( p.layer );

        return n;
    };

    for( auto& [pi, pt] : padPt )
    {
        int    n = nodeAt( pt );
        TNODE& nd = nodes[n];

        if( nd.pad < 0 )
            nd.pad = pi;

        nd.x = m.pads[pi].x;
        nd.y = m.pads[pi].y;
        nd.net = m.pads[pi].net;
        nd.label = padName( m, pi );
    }

    for( auto& [vi, list] : viaPts )
    {
        const PHYS_VIA& v = m.vias[vi];

        for( size_t i = 0; i < list.size(); i++ )
        {
            int    n = nodeAt( list[i] );
            TNODE& nd = nodes[n];

            if( nd.pad < 0 )
            {
                nd.via = vi;
                nd.x = v.x;
                nd.y = v.y;
                nd.label = "via (" + Js( JR2( v.x ) ) + ", " + Js( JR2( v.y ) ) + ") " + layerName( v.layers[i] );
            }

            if( nd.net.empty() )
                nd.net = v.net;
        }
    }

    std::vector<TEDGE>& edges = topo.edges;
    double              tandSum = 0, tSum = 0;

    for( const TSTACK::DIEL& d : stack.diel )
    {
        tandSum += d.tand * d.t;
        tSum += d.t;
    }

    double tandAvg = stack.diel.empty() ? 0.02 : tandSum / std::max( 1e-9, tSum );

    auto lineOf = [&]( const PHYS_TRACK& t, double len )
    {
        TEDGE                e;
        std::string          tl = layerName( t.li );
        std::optional<TRACE> tr = TraceOn( topo.stackup, tl );
        double               z = tr ? Z0( *tr, t.w ) : 50;
        double               ee = eeffOf( tr, t.w );
        const TSTACK::CU*    cu = stack.Cu( tl );
        double               th = cu ? cu->t : 0.035;
        e.series = false;
        e.what = "track";
        e.z0 = z;
        e.td = ( len * std::sqrt( ee ) ) / C_MM_S;
        e.rdc = ( RHO_CU * ( len / 1000 ) ) / ( ( t.w / 1000 ) * ( th / 1000 ) );
        e.len = len;
        e.layer = tl;
        e.w = t.w;
        e.t = th;
        e.eeff = ee;
        e.er = tr ? tr->er : 4.4;
        e.tand = tandAvg;
        e.trace = tr;
        return e;
    };

    for( size_t i = 0; i < tracks.size(); i++ )
    {
        const PHYS_TRACK& t = m.tracks[tracks[i]];
        double            L = TrackLength( t );
        std::vector<CUT>  cs = cuts.count( (int) i ) ? cuts[(int) i] : std::vector<CUT>();
        std::stable_sort( cs.begin(), cs.end(), byU );
        cs.push_back( { 1, ends[i][1] } );
        int    prev = ends[i][0];
        double u0 = 0;

        for( const CUT& c : cs )
        {
            int    a = nodeAt( prev ), b = nodeAt( c.pt );
            double len = ( c.u - u0 ) * L;

            if( a != b && len > 1e-6 )
            {
                TEDGE e = lineOf( t, len );
                e.a = a;
                e.b = b;
                edges.push_back( e );
            }

            prev = c.pt;
            u0 = c.u;
        }
    }

    for( TNODE& nd : nodes )
    {
        if( nd.label.empty() )
        {
            std::string ls;

            for( size_t i = 0; i < nd.layers.size(); i++ )
                ls += ( i ? "/" : "" ) + nd.layers[i];

            nd.label = "(" + Js( JR2( nd.x ) ) + ", " + Js( JR2( nd.y ) ) + ") " + ls;
        }
    }

    for( TNODE& nd : nodes )
    {
        if( !nd.net.empty() )
            continue;

        std::string found;

        for( int ti : tracks )
        {
            const PHYS_TRACK& tt = m.tracks[ti];

            if( std::hypot( tt.x1 - nd.x, tt.y1 - nd.y ) < 0.05 || std::hypot( tt.x2 - nd.x, tt.y2 - nd.y ) < 0.05 )
            {
                found = tt.net;
                break;
            }
        }

        nd.net = !found.empty() ? found : net;
    }

    // via barrels: a line between each pair of layers it spans
    int viaNo = 0;

    for( auto& [vi, list] : viaPts )
    {
        const PHYS_VIA& v = m.vias[vi];
        viaNo++;

        for( size_t i = 0; i + 1 < list.size(); i++ )
        {
            int a = nodeAt( list[i] ), b = nodeAt( list[i + 1] );

            if( a == b )
                continue;

            std::string la = layerName( v.layers[i] ), lb = layerName( v.layers[i + 1] );
            double      h, er;
            stack.Between( la, lb, h, er );
            const TSTACK::CU* cu = stack.Cu( lb );
            double            len = h + ( cu ? cu->t : 0.035 );
            TEDGE             e;
            e.a = a;
            e.b = b;
            e.what = "via";
            e.z0 = ViaZ( v.drill, v.size, er );
            e.td = ( len * std::sqrt( er ) ) / C_MM_S;
            e.rdc = ( RHO_CU * len / 1000 ) / ( M_PI * ( v.drill / 1000 ) * 25e-6 );
            e.len = len;
            e.eeff = er;
            e.er = er;
            e.tand = 0.02;
            e.layer = la + "-" + lb;
            e.via = viaNo;
            edges.push_back( e );
        }
    }

    // parts in series, and from the net to ground or a supply
    for( size_t fi = 0; fi < m.footprints.size(); fi++ )
    {
        const PHYS_FP& f = m.footprints[fi];

        if( !isPassive2( m, f ) || f.dnp )
            continue;

        std::vector<int> ps = numberedPads( m, f );
        int              a = ps[0], b = ps[1];
        char             kind = Rx( f.ref, "^C" ) ? 'C' : Rx( f.ref, "^(L|FB)" ) ? 'L' : 'R';
        std::optional<double> val = Rx( f.ref, "^(JP|SJ|NT)" ) ? std::optional<double>( 0 ) : PartValue( f.value, kind );

        if( Rx( f.ref, "^FB" ) )
            val = std::nullopt;

        bool isSeries = std::find( series.begin(), series.end(), (int) fi ) != series.end();

        // a resistor to a rail whose value cannot be read is left out (a short to the rail would hold the net there)
        if( kind == 'R' && !val && !isSeries )
        {
            if( netSet.count( m.pads[a].net ) || netSet.count( m.pads[b].net ) )
            {
                std::string n = f.ref + "'s value \"" + f.value + "\" could not be read, so it is left out.";

                if( std::find( notes.begin(), notes.end(), n ) == notes.end() )
                    notes.push_back( n );
            }

            continue;
        }

        std::optional<double> R, L, C;

        if( kind == 'C' )
            C = val ? *val : 100e-9;
        else if( kind == 'L' )
        {
            if( !val )
            {
                R = 0.1;
                L = 50e-9;
            }
            else
                L = *val;
        }
        else
            R = val ? *val : 0;

        if( isSeries )
        {
            if( !padPtOf.count( a ) || !padPtOf.count( b ) )
                continue;

            TEDGE e;
            e.a = nodeAt( padPtOf[a] );
            e.b = nodeAt( padPtOf[b] );
            e.series = true;
            e.what = "part";
            e.ref = f.ref;
            e.eeff = 1;
            e.er = 1;
            e.tand = 0;
            e.R = R;
            e.L = L;
            e.C = C;
            edges.push_back( e );
            continue;
        }

        for( auto [x, y] : { std::pair<int, int>{ a, b }, std::pair<int, int>{ b, a } } )
        {
            const std::string& xn = m.pads[x].net;
            const std::string& yn = m.pads[y].net;

            if( !netSet.count( xn ) || netSet.count( yn ) || yn.empty() )
                continue;

            if( !padPtOf.count( x ) )
                continue;

            double rail;

            if( IsGround( yn ) )
                rail = 0;
            else if( railName( yn ) )
            {
                double v = VoltsOf( yn );

                // a DDR termination rail: half of VDDQ
                if( v < 0 )
                    v = Rx( yn, "VTT" ) ? ( Rx( yn + " " + net, "DDR4|LPDDR4|POD" ) ? 0.6 : 0.75 ) : 0;

                rail = v;
            }
            else
                continue;

            TLOAD l;
            l.node = nodeAt( padPtOf[x] );
            l.ref = f.ref;
            l.rail = rail;
            l.railNet = Bare( yn );
            l.R = R;
            l.L = L;
            l.C = C;
            topo.loads.push_back( l );
        }
    }

    for( auto& [pi, pt] : padPt )
    {
        const PHYS_FP& f = m.footprints[m.pads[pi].fp];

        if( !isChip( m, f ) )
            continue;

        TPIN p;
        p.node = nodeAt( pt );
        p.pad = pi;
        p.name = padName( m, pi );
        p.ref = f.ref;
        p.pintype = m.pads[pi].pinType;
        p.padNet = m.pads[pi].net;
        p.padNumber = m.pads[pi].number;
        p.role = RoleOf( f );
        p.chip = Rx( f.ref, R"(^(U|IC|M|MOD|Q)\d)" ) && p.role == PIN_ROLE::CHIP;
        topo.pins.push_back( p );
    }

    for( const PHYS_FILL& fl : m.fills )
    {
        if( fl.net.empty() || !netSet.count( fl.net ) )
            continue;

        std::string l = layerName( fl.li );

        if( std::find( topo.pours.begin(), topo.pours.end(), l ) == topo.pours.end() )
            topo.pours.push_back( l );
    }

    if( !topo.pours.empty() )
    {
        std::string ls;

        for( size_t i = 0; i < topo.pours.size(); i++ )
            ls += ( i ? ", " : "" ) + topo.pours[i];

        notes.push_back( "The net also has poured copper on " + ls + "; it is left out of the lines." );
    }

    if( stack.assumed )
        notes.push_back( "The board has no physical stackup: the usual build for its layer count is assumed." );

    if( nets.size() > 1 )
    {
        std::string through, to;

        for( size_t i = 0; i < series.size(); i++ )
            through += ( i ? ", " : "" ) + m.footprints[series[i]].ref + " " + m.footprints[series[i]].value;

        for( size_t i = 1; i < nets.size(); i++ )
            to += ( i > 1 ? ", " : "" ) + Bare( nets[i] );

        notes.push_back( "Followed through " + through + " to " + to + "." );
    }

    topo.nets = nets;
    simplify( topo );
    return topo;
}

// ---------------------------------------------------------------- drivers and receivers

/// String.localeCompare as it orders pin names: letters without case, punctuation before digits before letters.
static int localeCompare( const std::string& a, const std::string& b )
{
    auto cls = []( unsigned char c ) { return std::isalpha( c ) ? 2 : std::isdigit( c ) ? 1 : 0; };
    size_t n = std::min( a.size(), b.size() );

    for( size_t i = 0; i < n; i++ )
    {
        unsigned char x = a[i], y = b[i];

        if( x == y )
            continue;

        int cx = cls( x ), cy = cls( y );

        if( cx != cy )
            return cx < cy ? -1 : 1;

        int lx = std::tolower( x ), ly = std::tolower( y );

        if( lx != ly )
            return lx < ly ? -1 : 1;
    }

    if( a.size() != b.size() )
        return a.size() < b.size() ? -1 : 1;

    // the same but for case: lower case first
    for( size_t i = 0; i < n; i++ )
        if( a[i] != b[i] )
            return std::islower( (unsigned char) a[i] ) ? -1 : 1;

    return 0;
}


ENDS PickEnds( const TOPOLOGY& t, const std::string& driver, const std::vector<std::string>& receivers )
{
    auto lower = []( std::string s )
    {
        for( char& c : s )
            c = (char) std::tolower( (unsigned char) c );

        return s;
    };

    auto byName = [&]( const std::string& s ) -> const TPIN*
    {
        for( const TPIN& p : t.pins )
            if( lower( p.name ) == lower( s ) )
                return &p;

        for( const TPIN& p : t.pins )
            if( lower( p.ref ) == lower( s ) )
                return &p;

        return nullptr;
    };

    std::string netsText;

    for( size_t i = 0; i < t.nets.size(); i++ )
        netsText += ( i ? " / " : "" ) + Bare( t.nets[i] );

    const TPIN* d = nullptr;

    if( !driver.empty() )
    {
        d = byName( driver );

        if( !d )
        {
            std::string list;

            for( size_t i = 0; i < t.pins.size() && i < 12; i++ )
                list += ( i ? ", " : "" ) + t.pins[i].name;

            throw TOPOLOGY_ERROR( driver + " is not a pin of " + netsText + " (its pins: " + list + ")." );
        }
    }

    if( !d )
    {
        // a chip before a connector, an output before a pin that can drive, and the net asked for before the nets
        // past its series parts
        auto rank = [&]( const TPIN& p )
        {
            double r = p.chip ? 0 : p.role == PIN_ROLE::CONNECTOR ? 10 : 20;
            const std::string& pt = p.pintype;
            r += Rx( pt, "^output$|^tri_state$", false ) ? 0
                 : Rx( pt, "bidirectional", false )      ? 1
                 : !Rx( pt, "input|passive", false )     ? 2
                                                         : 3;
            return r;
        };

        std::vector<const TPIN*> sorted;

        for( const TPIN& p : t.pins )
            sorted.push_back( &p );

        // (and the pad's own net: the net asked for before the nets past its series parts)
        std::stable_sort( sorted.begin(), sorted.end(),
                          [&]( const TPIN* p, const TPIN* q )
                          {
                              double rp = rank( *p ), rq = rank( *q );
                              rp += p->padNet == t.nets[0] ? 0 : 0.5;
                              rq += q->padNet == t.nets[0] ? 0 : 0.5;

                              if( rp != rq )
                                  return rp < rq;

                              return localeCompare( p->name, q->name ) < 0;
                          } );

        if( !sorted.empty() )
            d = sorted[0];
    }

    if( !d )
        throw TOPOLOGY_ERROR( Bare( t.nets[0] ) + " has no chip or connector pin to drive it from." );

    ENDS out;
    out.driver = *d;

    if( !receivers.empty() )
    {
        for( const std::string& s : receivers )
        {
            const TPIN* p = byName( s );

            if( !p )
                throw TOPOLOGY_ERROR( s + " is not a pin of " + netsText + "." );

            out.receivers.push_back( *p );
        }
    }
    else
    {
        // by default the receivers are the chips and connectors: an ESD part, a crystal, a switch or a test point
        // is a load on the net but nothing reads the signal there
        for( const TPIN& p : t.pins )
            if( &p != d && ( p.role == PIN_ROLE::CHIP || p.role == PIN_ROLE::CONNECTOR ) )
                out.receivers.push_back( p );

        if( out.receivers.empty() )
            for( const TPIN& p : t.pins )
                if( &p != d )
                    out.receivers.push_back( p );
    }

    if( out.receivers.empty() )
        throw TOPOLOGY_ERROR( Bare( t.nets[0] ) + " has only one pin (" + d->name + "): nothing receives it." );

    return out;
}


std::set<int> Reached( const TOPOLOGY& t, int from )
{
    std::map<int, std::vector<int>> adj;

    for( const TEDGE& e : t.edges )
    {
        adj[e.a].push_back( e.b );
        adj[e.b].push_back( e.a );
    }

    std::set<int>    seen = { from };
    std::vector<int> q = { from };

    while( !q.empty() )
    {
        int n = q.back();
        q.pop_back();

        for( int m : adj[n] )
        {
            if( seen.insert( m ).second )
                q.push_back( m );
        }
    }

    return seen;
}


std::optional<std::vector<PATH_STEP>> PathBetween( const TOPOLOGY& t, int from, int to )
{
    struct NB
    {
        int e, n;
    };

    std::map<int, std::vector<NB>> adj;

    for( size_t i = 0; i < t.edges.size(); i++ )
    {
        adj[t.edges[i].a].push_back( { (int) i, t.edges[i].b } );
        adj[t.edges[i].b].push_back( { (int) i, t.edges[i].a } );
    }

    std::map<int, NB> prev;
    std::deque<int>   q = { from };
    std::set<int>     seen = { from };

    while( !q.empty() )
    {
        int n = q.front();
        q.pop_front();

        if( n == to )
            break;

        for( const NB& x : adj[n] )
        {
            if( seen.insert( x.n ).second )
            {
                prev[x.n] = { x.e, n };
                q.push_back( x.n );
            }
        }
    }

    if( !seen.count( to ) )
        return std::nullopt;

    std::vector<PATH_STEP> out;
    int                    c = to;

    while( c != from )
    {
        const NB& p = prev[c];
        out.insert( out.begin(), { p.e, t.edges[p.e].a == p.n } );
        c = p.n;
    }

    return out;
}


PATH_DELAY PathDelay( const TOPOLOGY& t, const std::vector<PATH_STEP>& path )
{
    // a via is counted once, however many layer pairs of its barrel the path goes through
    PATH_DELAY    d;
    std::set<int> vias;

    for( const PATH_STEP& p : path )
    {
        const TEDGE& e = t.edges[p.edge];
        d.td += e.td;
        d.len += e.what == "track" ? e.len : 0;

        if( e.what == "via" )
            vias.insert( e.via ? e.via : -p.edge - 1 );
    }

    d.vias = (int) vias.size();
    return d;
}

// ---------------------------------------------------------------- the tracks of other nets beside the net's own

std::vector<COUPLED_RUN> CoupledRuns( const PHYSICS& m, const std::vector<std::string>& victimNets,
                                      const RUN_OPTIONS& o )
{
    STACKUP               stackup = StackupOf( m );
    std::set<std::string> vs( victimNets.begin(), victimNets.end() );
    double                minLen = o.minLen;

    auto lowerBare = []( const std::string& n )
    {
        std::string s = Bare( n );

        for( char& c : s )
            c = (char) std::tolower( (unsigned char) c );

        return s;
    };

    std::vector<const PHYS_TRACK*>                mine;
    std::map<int, std::vector<const PHYS_TRACK*>> byLayer;

    for( const PHYS_TRACK& t : m.tracks )
    {
        if( t.net.empty() || t.arc )
            continue;

        if( vs.count( t.net ) )
        {
            mine.push_back( &t );
            continue;
        }

        if( IsGround( t.net ) || IsSupply( t.net ) )
            continue;

        if( o.hasOnly )
        {
            bool hit = false;

            for( const std::string& n : o.only )
                if( lowerBare( n ) == lowerBare( t.net ) )
                    hit = true;

            if( !hit )
                continue;
        }

        byLayer[t.li].push_back( &t );
    }

    std::vector<COUPLED_RUN> runs;

    for( const PHYS_TRACK* v : mine )
    {
        std::string          vl = m.copper[v->li].name;
        std::optional<TRACE> tr = TraceOn( stackup, vl );
        double               maxGap = o.maxGap ? *o.maxGap : std::max( 0.5, 4 * ( tr ? tr->h : 0.2 ) );
        double               dx = v->x2 - v->x1, dy = v->y2 - v->y1, L = std::hypot( dx, dy );

        if( L < minLen )
            continue;

        double ux = dx / L, uy = dy / L;

        for( const PHYS_TRACK* a : byLayer[v->li] )
        {
            double ax = a->x2 - a->x1, ay = a->y2 - a->y1, La = std::hypot( ax, ay );

            if( La < 1e-6 )
                continue;

            if( std::abs( ux * ay - uy * ax ) / La > std::sin( M_PI / 12 ) )
                continue;

            double s1 = ( a->x1 - v->x1 ) * ux + ( a->y1 - v->y1 ) * uy;
            double s2 = ( a->x2 - v->x1 ) * ux + ( a->y2 - v->y1 ) * uy;
            double lo = std::max( 0.0, std::min( s1, s2 ) ), hi = std::min( L, std::max( s1, s2 ) );

            if( hi - lo < minLen )
                continue;

            double mid = ( lo + hi ) / 2;
            double px = v->x1 + ux * mid, py = v->y1 + uy * mid;
            double d = DistToTrack( *a, px, py ) - ( a->w + v->w ) / 2;

            if( d > maxGap || d < 0 )
                continue;

            COUPLED_RUN r;
            r.aggressor = a->net;
            r.layer = vl;
            r.len = hi - lo;
            r.gap = d;
            r.w = v->w;
            r.wa = a->w;
            r.at = { v->x1 + ux * lo, v->y1 + uy * lo };
            r.to = { v->x1 + ux * hi, v->y1 + uy * hi };
            r.trace = tr;
            runs.push_back( r );
        }
    }

    // per aggressor and layer: lengths add, the nearest gap and its widths stand for the run
    std::vector<std::string>           order;
    std::map<std::string, COUPLED_RUN> merged;

    for( const COUPLED_RUN& r : runs )
    {
        std::string k = r.aggressor + "|" + r.layer + "|" + Js( JsRound( r.gap * 20 ) );
        auto        it = merged.find( k );

        if( it == merged.end() )
        {
            merged[k] = r;
            order.push_back( k );
        }
        else
        {
            it->second.len += r.len;

            if( r.gap < it->second.gap )
                it->second.gap = r.gap;
        }
    }

    std::vector<COUPLED_RUN> out;

    for( const std::string& k : order )
    {
        COUPLED_RUN r = merged[k];
        r.len = JR3( r.len );
        r.gap = JR3( r.gap );
        out.push_back( r );
    }

    std::stable_sort( out.begin(), out.end(),
                      []( const COUPLED_RUN& p, const COUPLED_RUN& q )
                      {
                          return q.len / ( 1 + q.gap ) - p.len / ( 1 + p.gap ) < 0;
                      } );

    return out;
}



namespace
{
struct SECTION_ACC
{
    NET_SECTION s;
    double      z = 0, len = 0, td = 0;
    int         via = -1;
};
}


std::vector<NET_SECTION> NetSections( const TOPOLOGY& t, int from, const std::vector<std::pair<int, std::string>>& receivers )
{
    std::vector<NET_SECTION> out;
    std::set<int>            used;
    std::vector<int>         usedOrder;
    std::map<int, int>       deg;

    for( const TEDGE& e : t.edges )
    {
        deg[e.a]++;
        deg[e.b]++;
    }

    auto degOf = [&]( int n ) { auto it = deg.find( n ); return it == deg.end() ? 0 : it->second; };
    auto xy = [&]( int n, double* p )
    {
        p[0] = JR3( t.nodes[n].x );
        p[1] = JR3( t.nodes[n].y );
    };
    auto reversed = []( const std::string& l )
    {
        size_t d = l.find( '-' );
        return d == std::string::npos ? l : l.substr( d + 1 ) + "-" + l.substr( 0, d );
    };
    auto same = [&]( const SECTION_ACC& s, const TEDGE& e )
    {
        if( e.what == "track" && s.s.what == "track" )
            return s.s.layer == e.layer && std::abs( s.s.width.value_or( -1 ) - ( std::isfinite( e.w ) ? e.w : -2 ) ) < 1e-6
                   && std::abs( s.s.z0 - e.z0 ) < 0.05;

        return e.what == "via" && s.s.what == "via" && s.via == e.via;
    };
    auto add = [&]( std::vector<SECTION_ACC>& list, const TEDGE& e, int a, int b, const std::string& route, bool joinable )
    {
        // a via piece's layers in the order the signal passes them
        std::string layer = e.what == "via" && !e.layer.empty() && a != e.a ? reversed( e.layer ) : e.layer;

        if( joinable && !list.empty() && same( list.back(), e ) )
        {
            SECTION_ACC& l = list.back();
            l.len += e.len;
            l.td += e.td;
            l.z += e.z0 * std::max( e.len, 1e-6 );
            xy( b, l.s.to );

            if( e.what == "via" && !layer.empty() )
                l.s.layer = l.s.layer.substr( 0, l.s.layer.find( '-' ) ) + "-" + layer.substr( layer.rfind( '-' ) + 1 );

            return;
        }

        SECTION_ACC x;
        x.s.what = e.series ? "part" : e.what;
        x.s.route = route;
        x.s.layer = layer;
        xy( a, x.s.from );
        xy( b, x.s.to );

        if( e.what == "track" && std::isfinite( e.w ) )
            x.s.width = JR3( e.w );

        if( e.series )
            x.s.ref = e.ref;

        x.z = e.z0 * std::max( e.len, 1e-6 );
        x.len = e.len;
        x.td = e.td;
        x.via = e.what == "via" ? e.via : -1;
        list.push_back( x );
    };
    auto finish = [&]( std::vector<SECTION_ACC>& list )
    {
        std::optional<double> prev;

        for( SECTION_ACC& x : list )
        {
            NET_SECTION& s = x.s;
            s.len = JR2( x.len );
            s.tdPs = JsRound( x.td * 1e13 ) / 10;
            s.z0 = s.what == "part" ? 0 : JsRound( x.z / std::max( x.len, 1e-6 ) * 10 ) / 10;

            if( s.what != "part" && prev && *prev > 0 )
            {
                int pct = (int) JsRound( ( s.z0 - *prev ) / *prev * 100 );

                if( pct )
                    s.stepPct = pct;
            }

            if( s.what != "part" )
                prev = s.z0;

            out.push_back( s );
        }
    };

    // the ways to the receivers
    for( const auto& [node, name] : receivers )
    {
        std::optional<std::vector<PATH_STEP>> path = PathBetween( t, from, node );

        if( !path )
            continue;

        std::vector<SECTION_ACC> list;
        bool                     joinable = false;

        for( const PATH_STEP& p : *path )
        {
            const TEDGE& e = t.edges[p.edge];
            int          a = p.fwd ? e.a : e.b, b = p.fwd ? e.b : e.a;

            if( used.count( p.edge ) )
            {
                joinable = false;
                continue;
            }

            used.insert( p.edge );
            usedOrder.push_back( p.edge );
            add( list, e, a, b, name, joinable && ( degOf( a ) == 2 || e.what == "via" ) );
            joinable = true;
        }

        finish( list );
    }

    // the side branches: walked out from where they leave the way, a stretch joined while it does not fork
    std::map<int, std::vector<int>> adj;

    for( size_t i = 0; i < t.edges.size(); i++ )
    {
        adj[t.edges[i].a].push_back( (int) i );
        adj[t.edges[i].b].push_back( (int) i );
    }

    std::deque<int> queue;
    std::set<int>   seen;

    for( int i : usedOrder )
    {
        for( int n : { t.edges[i].a, t.edges[i].b } )
            if( seen.insert( n ).second )
                queue.push_back( n );
    }

    if( usedOrder.empty() && seen.insert( from ).second )
        queue.push_back( from );

    while( !queue.empty() )
    {
        int n = queue.front();
        queue.pop_front();

        for( int i : adj[n] )
        {
            if( used.count( i ) )
                continue;

            std::vector<SECTION_ACC> list;
            int                      a = n, ei = i, tipNode = n;
            bool                     joinable = false;

            for( ;; )
            {
                used.insert( ei );
                const TEDGE& e = t.edges[ei];
                int          b = e.a == a ? e.b : e.a;
                add( list, e, a, b, "branch", joinable );
                tipNode = b;

                if( !seen.insert( b ).second )
                    break;

                std::vector<int> next;

                for( int j : adj[b] )
                    if( !used.count( j ) )
                        next.push_back( j );

                if( degOf( b ) != 2 || next.size() != 1 )
                {
                    queue.push_back( b );
                    break;
                }

                a = b;
                ei = next[0];
                joinable = true;
            }

            // a track that leads to nothing (no pin, no part) is a stub
            bool pinHere = std::any_of( t.pins.begin(), t.pins.end(), [&]( const TPIN& p ) { return p.node == tipNode; } )
                           || std::any_of( t.loads.begin(), t.loads.end(), [&]( const TLOAD& l ) { return l.node == tipNode; } );

            if( !list.empty() && list.back().s.what == "track" && degOf( tipNode ) == 1 && !pinHere )
                list.back().s.what = "stub";

            finish( list );
        }
    }

    return out;
}

} // namespace ANALYSIS
