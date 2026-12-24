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

#include "si_ddr.h"
#include "si_common.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <set>

namespace ANALYSIS
{

static const char* MEMORY = R"(DDR|SDRAM|MT4[0-2]|MT5[2-3]|MT6[0-2]|K4[ABEFHU]|H5[ATAN]|H9|IS4[36]|NT5|W63|W97|W94|AS4C|EDB|KVR|LPDDR)";

/// JEDEC base setup / hold (ps) by family and data rate, before slew derating (JESD79-2, -3, -4).
static const std::map<std::string, std::map<int, std::array<double, 4>>>& timingTable()
{
    static const std::map<std::string, std::map<int, std::array<double, 4>>> T = {
        { "ddr2", { { 400, { 150, 275, 350, 475 } }, { 533, { 100, 225, 250, 375 } }, { 667, { 100, 175, 200, 275 } },
                    { 800, { 50, 125, 175, 250 } } } },
        { "ddr3", { { 800, { 75, 150, 200, 275 } }, { 1066, { 25, 100, 125, 200 } }, { 1333, { 30, 65, 65, 140 } },
                    { 1600, { 10, 45, 45, 120 } }, { 1866, { 68, 70, 65, 100 } }, { 2133, { 55, 55, 60, 95 } } } },
        { "ddr4", { { 1600, { 0, 0, 115, 140 } }, { 1866, { 0, 0, 100, 125 } }, { 2133, { 0, 0, 80, 105 } },
                    { 2400, { 0, 0, 62, 87 } }, { 2666, { 0, 0, 55, 80 } }, { 3200, { 0, 0, 40, 65 } } } },
        { "lpddr4", { { 3200, { 0, 0, 62, 62 } }, { 4266, { 0, 0, 62, 62 } } } },
    };
    return T;
}


std::optional<DDR_GROUP> DdrGroup( const std::string& net )
{
    std::string b = Upper( Bare( net ) );
    size_t      cut = b.find_last_of( "/." );

    if( cut != std::string::npos )
        b = b.substr( cut + 1 );

    {
        std::vector<std::string> p = RxMatch( b, R"(^(DDR\d?|MEM|SDRAM|DRAM|LP\d?)_?)", false );

        if( !p.empty() )
            b = b.substr( p[0].size() );
    }

    DDR_GROUP                g;
    std::vector<std::string> m = RxMatch( b, R"(^DQS(\d*)(_?[PNTC]|[+-]|#|_?BAR)?$)", false );

    if( m.empty() )
        m = RxMatch( b, R"(^(?:L|U)?DQS(\d*)(_?[PNTC]|[+-])?$)", false );

    if( !m.empty() )
    {
        g.group = "dqs";
        g.lane = m[1].empty() ? 0 : std::atoi( m[1].c_str() );
        g.neg = Rx( m[2], "N|C|-|#|BAR", false );
        return g;
    }

    m = RxMatch( b, R"(^DQS_?([PNTC])(\d+)$)", false );

    if( !m.empty() )
    {
        g.group = "dqs";
        g.lane = std::atoi( m[2].c_str() );
        g.neg = Rx( m[1], "N|C", false );
        return g;
    }

    m = RxMatch( b, R"(^DQ(\d+)$)", false );

    if( !m.empty() )
    {
        g.group = "dq";
        g.lane = (int) std::floor( std::atof( m[1].c_str() ) / 8 );
        return g;
    }

    m = RxMatch( b, R"(^(?:DM|DQM|DMI)(\d*)$)", false );

    if( !m.empty() )
    {
        g.group = "dm";
        g.lane = m[1].empty() ? 0 : std::atoi( m[1].c_str() );
        return g;
    }

    m = RxMatch( b, R"(^(?:CK|CLK)(\d*)(_?[PNTC]|[+-]|#)?$)", false );

    if( !m.empty() )
    {
        g.group = "ck";
        g.neg = Rx( m[2], "N|C|-|#", false );
        return g;
    }

    if( Rx( b, R"(^(M?A\d+|BA\d|BG\d|RAS[#N]?|CAS[#N]?|WE[#N]?|CS\d*[#N]?|CKE\d*|ODT\d*|ACT[#N]?|PAR(ITY)?|CA\d+)$)",
            false ) )
    {
        g.group = "addr";
        return g;
    }

    return std::nullopt;
}


DDR_RESULT DdrTiming( const PHYSICS& m, const DDR_OPTIONS& o )
{
    // every net name: the tracks' first, then the pads'
    std::vector<std::string> names;
    {
        std::set<std::string> seen;

        for( const PHYS_TRACK& t : m.tracks )
            if( !t.net.empty() && seen.insert( t.net ).second )
                names.push_back( t.net );

        for( const PHYS_FP& f : m.footprints )
            for( int pi : f.pads )
                if( !m.pads[pi].net.empty() && seen.insert( m.pads[pi].net ).second )
                    names.push_back( m.pads[pi].net );
    }

    struct BUS
    {
        std::string net;
        DDR_GROUP   g;
    };

    std::vector<BUS> bus;

    for( const std::string& n : names )
        if( std::optional<DDR_GROUP> g = DdrGroup( n ) )
            bus.push_back( { n, *g } );

    if( bus.empty() )
        throw TOPOLOGY_ERROR( "No DDR nets were found by name (DQ0, DQS0_P, DM0, A0, BA0, CK_P …)." );

    // a DDR bus has its strobes or at least its differential clock
    auto any = [&]( auto pred ) { return std::any_of( bus.begin(), bus.end(), pred ); };

    if( !any( []( const BUS& x ) { return x.g.group == "dqs"; } )
        && !( any( []( const BUS& x ) { return x.g.group == "ck" && !x.g.neg; } )
              && any( []( const BUS& x ) { return x.g.group == "ck" && x.g.neg; } ) ) )
    {
        std::string first;

        for( size_t i = 0; i < bus.size() && i < 3; i++ )
            first += ( i ? ", " : "" ) + Bare( bus[i].net );

        throw TOPOLOGY_ERROR( std::to_string( bus.size() ) + " nets are named like a memory bus (" + first
                              + " …) but there is no data strobe (DQS) or differential clock (CK_P / CK_N): this is "
                                "not a DDR bus, so its DDR timing is not checked." );
    }

    std::string family = o.family;

    if( family.empty() )
        family = any( []( const BUS& x ) { return Rx( x.net, "DDR4" ); } )     ? "ddr4"
                 : any( []( const BUS& x ) { return Rx( x.net, "LPDDR4" ); } ) ? "lpddr4"
                 : any( []( const BUS& x ) { return Rx( x.net, "DDR2" ); } )   ? "ddr2"
                                                                               : "ddr3";

    static const std::map<std::string, double> TOP = { { "ddr2", 800 }, { "ddr3", 1600 }, { "ddr4", 2400 },
                                                       { "lpddr4", 3200 } };
    double rate = o.rateMts && *o.rateMts ? *o.rateMts : TOP.count( family ) ? TOP.at( family ) : NAN;
    double ui = 1e6 / rate, tck = 2 * ui;

    // the chips on the bus: the memories by part, the controller the other chip with most bus pins
    std::set<std::string> busNets;

    for( const BUS& x : bus )
        busNets.insert( x.net );

    std::vector<std::pair<int, int>> count;

    for( size_t fi = 0; fi < m.footprints.size(); fi++ )
    {
        const PHYS_FP& f = m.footprints[fi];

        if( !Rx( f.ref, R"(^(U|IC)\d)" ) )
            continue;

        int n = 0;

        for( int pi : f.pads )
            n += busNets.count( m.pads[pi].net ) ? 1 : 0;

        if( n )
            count.push_back( { (int) fi, n } );
    }

    std::stable_sort( count.begin(), count.end(), []( auto& a, auto& b ) { return b.second - a.second < 0; } );
    std::vector<int> chips;

    for( auto& [fi, n] : count )
        chips.push_back( fi );

    std::vector<int> mems;

    for( int fi : chips )
    {
        const PHYS_FP& f = m.footprints[fi];

        if( !o.memories.empty() ? std::find( o.memories.begin(), o.memories.end(), f.ref ) != o.memories.end()
                                : Rx( f.value + " " + f.lib, MEMORY ) )
            mems.push_back( fi );
    }

    int ctrl = -1;

    for( int fi : chips )
    {
        if( !o.controller.empty() ? m.footprints[fi].ref == o.controller
                                  : std::find( mems.begin(), mems.end(), fi ) == mems.end() )
        {
            ctrl = fi;
            break;
        }
    }

    if( ctrl < 0 )
        throw TOPOLOGY_ERROR( "The controller was not found: name it (controller: \"U1\")." );

    std::vector<int> memList = mems;

    if( memList.empty() )
        for( int fi : chips )
            if( fi != ctrl )
                memList.push_back( fi );

    if( memList.empty() )
        throw TOPOLOGY_ERROR( "No memory part was found on the bus: name them (memories: [\"U2\"])." );

    const auto& tvAll = timingTable();
    const auto& tv = tvAll.count( family ) ? tvAll.at( family ) : tvAll.at( "ddr3" );
    int         near_ = tv.begin()->first;

    for( auto& [k, v] : tv )
        if( std::abs( k - rate ) < std::abs( near_ - rate ) )
            near_ = k;

    const std::array<double, 4>& base = tv.at( near_ );
    DDR_RESULT                   out;
    out.timing.tDs = o.tDsPs ? *o.tDsPs : base[0];
    out.timing.tDh = o.tDhPs ? *o.tDhPs : base[1];
    out.timing.tIs = o.tIsPs ? *o.tIsPs : base[2];
    out.timing.tIh = o.tIhPs ? *o.tIhPs : base[3];
    out.timing.source = std::string( ( o.tDsPs && *o.tDsPs ) || ( o.tIsPs && *o.tIsPs ) ? "given, else " : "" )
                        + "JEDEC " + Upper( family ) + "-" + std::to_string( near_ )
                        + " base values (no slew derating)";

    if( family == "ddr4" || family == "lpddr4" )
        out.timing.dqMaskUi = family == "ddr4" ? 0.2 : 0.22;

    struct BUDGET
    {
        double dq, addr, pair;
    };

    static const std::map<std::string, BUDGET> BUDGETS = { { "ddr2", { 30, 50, 5 } },
                                                           { "ddr3", { 20, 25, 3 } },
                                                           { "ddr4", { 10, 20, 2 } },
                                                           { "lpddr4", { 8, 15, 2 } } };
    BUDGET budget = BUDGETS.count( family ) ? BUDGETS.at( family ) : BUDGETS.at( "ddr3" );
    std::vector<std::string>&          notes = out.notes;
    std::vector<DDR_RESULT::FINDING>&  findings = out.findings;
    bool                               simulate = o.simulate;
    std::vector<DDR_NET>&              nets = out.nets;
    std::set<int>                      memSet( memList.begin(), memList.end() );

    for( const BUS& b : bus )
    {
        const std::string& net = b.net;
        int                drv = -1;

        for( int pi : m.footprints[ctrl].pads )
            if( m.pads[pi].net == net )
            {
                drv = pi;
                break;
            }

        if( drv < 0 )
            continue;

        DDR_NET dn;
        dn.net = Bare( net );
        dn.group = b.g.group;
        dn.lane = b.g.lane;
        std::optional<WAVE_RESULT> w;
        TOPOLOGY                   t;

        try
        {
            t = NetTopology( m, net );
        }
        catch( const ANALYSIS_ERROR& )
        {
            continue;
        }

        const TPIN* drvPin = nullptr;

        for( const TPIN& p : t.pins )
            if( p.pad == drv )
            {
                drvPin = &p;
                break;
            }

        if( !drvPin )
            continue;

        std::vector<const TPIN*> memPins;

        for( const TPIN& p : t.pins )
            if( memSet.count( m.pads[p.pad].fp ) )
                memPins.push_back( &p );

        if( memPins.empty() )
            continue;

        if( simulate )
        {
            try
            {
                WAVE_OPTIONS wo;
                wo.net = net;
                wo.driver = drvPin->name;

                for( const TPIN& p : t.pins )
                    if( &p != drvPin )
                        wo.receivers.push_back( p.name );

                wo.crosstalk = false;
                wo.models = o.models;
                w = SiWaveform( m, wo );
            }
            catch( const std::exception& e )
            {
                notes.push_back( Bare( net ) + ": " + e.what() );
            }
        }

        for( const TPIN* mp : memPins )
        {
            auto path = PathBetween( t, drvPin->node, mp->node );

            if( !path )
            {
                findings.push_back( { "error", Bare( net ) + " does not reach " + mp->name + " through the routing." } );
                continue;
            }

            PATH_DELAY       pd = PathDelay( t, *path );
            const RX_RESULT* rx = nullptr;

            if( w )
                for( const RX_RESULT& r : w->receivers )
                    if( r.pin == mp->name )
                    {
                        rx = &r;
                        break;
                    }

            dn.to.push_back( { mp->ref, mp->name, rx ? rx->delayRise : std::nullopt, JR3( pd.td * 1e9 ),
                               JR2( pd.len ) } );
        }

        if( w )
        {
            std::vector<const RX_RESULT*> list;

            for( const RX_RESULT& r : w->receivers )
                for( const TPIN* p : memPins )
                    if( p->name == r.pin )
                    {
                        list.push_back( &r );
                        break;
                    }

            std::stable_sort( list.begin(), list.end(),
                              []( const RX_RESULT* a, const RX_RESULT* b ) { return (int) a->ok < (int) b->ok; } );

            if( !list.empty() )
            {
                const RX_RESULT* worst = list[0];
                dn.quality = DDR_NET::QUALITY{ worst->overshoot, worst->ringback, worst->ok };

                if( !worst->ok )
                {
                    std::string texts;

                    for( const WAVE_FINDING& f : w->findings )
                        if( f.pin == worst->pin )
                            texts += ( texts.empty() ? "" : " " ) + f.text;

                    findings.push_back( { "warning", Bare( net ) + " at " + worst->pin + ": " + texts } );
                }
            }
        }

        nets.push_back( dn );
    }

    auto tOf = [&]( const DDR_NET& n, const std::string& mem ) -> std::optional<double>
    {
        for( const DDR_TO& q : n.to )
            if( q.memory == mem )
                return ( q.flightNs ? *q.flightNs : q.routeNs ) * 1000;

        return std::nullopt;
    };

    auto isNeg = []( const DDR_NET& n )
    {
        std::optional<DDR_GROUP> g = DdrGroup( n.net );
        return g && g->neg;
    };

    std::vector<DDR_CHECK>& checks = out.checks;
    double                  cs = o.controllerSkewPs ? *o.controllerSkewPs : 0;

    auto push = [&]( const std::string& check, const std::string& group, const std::string& memory, double value,
                     double limit, std::optional<double> margin, const std::string& worst )
    {
        double    mg = margin ? *margin : limit - std::abs( value );
        DDR_CHECK c;
        c.check = check;
        c.group = group;
        c.memory = memory;
        c.valuePs = JsRound( value * 10 ) / 10;
        c.limitPs = limit;
        c.marginPs = JsRound( mg * 10 ) / 10;
        c.ok = mg >= 0;
        c.worst = worst;
        checks.push_back( c );
    };

    struct SKEW
    {
        std::string net;
        double      s;
    };

    for( int memFi : memList )
    {
        const std::string& mem = m.footprints[memFi].ref;

        // byte lanes: DQ and DM against their strobe
        std::vector<int> lanes;

        for( const DDR_NET& n : nets )
            if( n.lane && ( n.group == "dq" || n.group == "dm" )
                && std::find( lanes.begin(), lanes.end(), *n.lane ) == lanes.end() )
                lanes.push_back( *n.lane );

        for( int lane : lanes )
        {
            std::optional<double> dqs;

            for( const DDR_NET& n : nets )
            {
                if( n.group == "dqs" && n.lane == lane && !isNeg( n ) )
                {
                    if( std::optional<double> x = tOf( n, mem ) )
                    {
                        dqs = x;
                        break;
                    }
                }
            }

            if( !dqs )
            {
                bool reaches = false;

                for( const DDR_NET& n : nets )
                    if( n.lane == lane )
                        for( const DDR_TO& q : n.to )
                            if( q.memory == mem )
                                reaches = true;

                if( reaches )
                    findings.push_back( { "warning", "Byte lane " + std::to_string( lane ) + " reaches " + mem
                                                             + " but its DQS" + std::to_string( lane )
                                                             + " does not: the lane's skew cannot be checked." } );

                continue;
            }

            std::vector<SKEW> sk;

            for( const DDR_NET& n : nets )
                if( n.lane == lane && ( n.group == "dq" || n.group == "dm" ) )
                    if( std::optional<double> x = tOf( n, mem ) )
                        sk.push_back( { n.net, *x - *dqs } );

            if( sk.empty() )
                continue;

            SKEW late = sk[0], early = sk[0];

            for( const SKEW& s : sk )
            {
                if( s.s > late.s )
                    late = s;

                if( s.s < early.s )
                    early = s;
            }

            const SKEW& worst = std::abs( late.s ) > std::abs( early.s ) ? late : early;
            std::string lg = "lane " + std::to_string( lane );
            push( "DQ to DQS skew", lg, mem, worst.s, budget.dq, std::nullopt, worst.net );

            if( out.timing.dqMaskUi )
            {
                double lim = ( ui - *out.timing.dqMaskUi * ui ) / 2;
                double mx = std::max( std::abs( late.s ), std::abs( early.s ) );
                push( "DQ receiver mask margin", lg, mem, mx, lim, lim - mx - cs, worst.net );
            }
            else
            {
                push( "Data setup margin (tDS)", lg, mem, std::max( 0.0, late.s ), ui / 2 - out.timing.tDs,
                      ui / 2 - out.timing.tDs - std::max( 0.0, late.s ) - cs, late.net );
                push( "Data hold margin (tDH)", lg, mem, std::max( 0.0, -early.s ), ui / 2 - out.timing.tDh,
                      ui / 2 - out.timing.tDh - std::max( 0.0, -early.s ) - cs, early.net );
            }
        }

        // address and command against the clock
        std::optional<double> ck;

        for( const DDR_NET& n : nets )
        {
            if( n.group == "ck" && !isNeg( n ) )
            {
                if( std::optional<double> x = tOf( n, mem ) )
                {
                    ck = x;
                    break;
                }
            }
        }

        std::vector<SKEW> addr;

        for( const DDR_NET& n : nets )
            if( n.group == "addr" )
                if( std::optional<double> x = tOf( n, mem ) )
                    addr.push_back( { n.net, *x } );

        if( !addr.empty() && ck )
        {
            std::vector<SKEW> sk;

            for( const SKEW& a : addr )
                sk.push_back( { a.net, a.s - *ck } );

            SKEW late = sk[0], early = sk[0];

            for( const SKEW& s : sk )
            {
                if( s.s > late.s )
                    late = s;

                if( s.s < early.s )
                    early = s;
            }

            const SKEW& worst = std::abs( late.s ) > std::abs( early.s ) ? late : early;
            push( "Address/command to CK skew", "addr/cmd", mem, worst.s, budget.addr, std::nullopt, worst.net );
            push( "Address setup margin (tIS)", "addr/cmd", mem, std::max( 0.0, late.s ), tck / 2 - out.timing.tIs,
                  tck / 2 - out.timing.tIs - std::max( 0.0, late.s ) - cs, late.net );
            push( "Address hold margin (tIH)", "addr/cmd", mem, std::max( 0.0, -early.s ), tck / 2 - out.timing.tIh,
                  tck / 2 - out.timing.tIh - std::max( 0.0, -early.s ) - cs, early.net );
        }
        else if( !addr.empty() )
        {
            findings.push_back( { "warning", "The clock does not reach " + mem
                                                     + ": the address and command timing cannot be checked." } );
        }

        // DQS to CK at the memory: trained by write levelling on DDR3 and later, a hard limit on DDR2
        std::vector<SKEW> dqs0;

        for( const DDR_NET& n : nets )
            if( n.group == "dqs" && !isNeg( n ) )
                if( std::optional<double> x = tOf( n, mem ) )
                    dqs0.push_back( { n.net, *x } );

        if( !dqs0.empty() && ck )
        {
            SKEW worst = dqs0[0];

            for( const SKEW& s : dqs0 )
                if( std::abs( s.s - *ck ) > std::abs( worst.s - *ck ) )
                    worst = s;

            if( family == "ddr2" )
                push( "DQS to CK (tDQSS)", "strobe", mem, worst.s - *ck, 0.25 * tck, std::nullopt, worst.net );
            else
                notes.push_back( "DQS to CK at " + mem + ": " + Js( JsRound( worst.s - *ck ) ) + " ps (" + worst.net
                                 + "); write levelling trains it out on " + Upper( family ) + "." );
        }
    }

    // pairs: the two halves of each DQS and of the clock
    for( const char* g : { "dqs", "ck" } )
    {
        std::vector<std::string>                         order;
        std::map<std::string, std::vector<const DDR_NET*>> byLane;

        for( const DDR_NET& n : nets )
        {
            if( n.group != g )
                continue;

            std::string k = n.lane ? std::to_string( *n.lane ) : "";

            if( !byLane.count( k ) )
                order.push_back( k );

            byLane[k].push_back( &n );
        }

        for( const std::string& k : order )
        {
            const DDR_NET* p = nullptr;
            const DDR_NET* q = nullptr;

            for( const DDR_NET* n : byLane[k] )
            {
                if( !p && !isNeg( *n ) )
                    p = n;

                if( !q && isNeg( *n ) )
                    q = n;
            }

            if( !p || !q )
                continue;

            for( int memFi : memList )
            {
                const std::string& mem = m.footprints[memFi].ref;
                const DDR_TO*      a = nullptr;
                const DDR_TO*      b = nullptr;

                for( const DDR_TO& x : p->to )
                    if( !a && x.memory == mem )
                        a = &x;

                for( const DDR_TO& x : q->to )
                    if( !b && x.memory == mem )
                        b = &x;

                if( !a || !b )
                    continue;

                bool dqs = std::string( g ) == "dqs";
                push( dqs ? "DQS" + k + " pair skew" : "CK pair skew", dqs ? "lane " + k : "clock", mem,
                      ( a->routeNs - b->routeNs ) * 1000, o.pairPs ? *o.pairPs : budget.pair, std::nullopt,
                      p->net + " / " + q->net );
            }
        }
    }

    for( const DDR_CHECK& c : checks )
        if( !c.ok )
            findings.push_back( { "error", c.check + " (" + c.group + ( c.memory.empty() ? "" : " at " + c.memory )
                                                   + "): " + Js( c.valuePs ) + " ps"
                                                   + ( c.worst.empty() ? "" : " on " + c.worst ) + ", margin "
                                                   + Js( c.marginPs ) + " ps." } );

    if( !simulate )
        notes.push_back( "Timing from the routed electrical length only (simulate: true adds each receiver's load)." );

    notes.push_back( Upper( family ) + "-" + Js( rate ) + ": UI " + Js( JR2( ui ) ) + " ps, tCK " + Js( JR2( tck ) )
                     + " ps. Flight times are from " + m.footprints[ctrl].ref
                     + "'s pin into each memory pin's load; skews are compared at each memory." );

    out.family = family;
    out.rateMts = rate;
    out.uiPs = JR2( ui );
    out.tckPs = JR2( tck );
    out.controller = m.footprints[ctrl].ref;

    for( int fi : memList )
        out.memories.push_back( m.footprints[fi].ref );

    out.ok = std::none_of( findings.begin(), findings.end(),
                           []( const DDR_RESULT::FINDING& f ) { return f.level == "error"; } );
    return out;
}


std::vector<std::string> DdrSummary( const DDR_RESULT& r )
{
    std::vector<const DDR_CHECK*> bad;

    for( const DDR_CHECK& c : r.checks )
        if( !c.ok )
            bad.push_back( &c );

    const DDR_CHECK* tight = nullptr;

    for( const DDR_CHECK& c : r.checks )
        if( !tight || c.marginPs < tight->marginPs )
            tight = &c;

    std::string mems;

    for( size_t i = 0; i < r.memories.size(); i++ )
        mems += ( i ? ", " : "" ) + r.memories[i];

    std::string second;

    if( !bad.empty() )
        second = std::to_string( bad.size() ) + " check" + ( bad.size() == 1 ? "" : "s" ) + " fail; the worst: "
                 + bad[0]->check + " at " + bad[0]->memory + ", margin " + Js( bad[0]->marginPs ) + " ps.";
    else if( tight )
        second = "Every check passes; the tightest: " + tight->check + " (" + tight->group + " at " + tight->memory
                 + "), margin " + Js( tight->marginPs ) + " ps.";
    else
        second = "No timing could be checked.";

    return { Upper( r.family ) + "-" + Js( r.rateMts ) + ": " + r.controller + " to " + mems + ", "
                     + std::to_string( r.nets.size() ) + " nets, " + std::to_string( r.checks.size() )
                     + " timing checks.",
             second };
}

} // namespace ANALYSIS
