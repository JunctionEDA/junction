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

#include "si_wave.h"
#include "kibis_lite.h"
#include "si_common.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <memory>
#include <mutex>
#include <set>

namespace ANALYSIS
{

static constexpr double C_MM_S = 299792458e3;

const char* USB_SLOW_RE = R"(CC\d|SBU|VBUS|_ID$|PWR|_EN|FLT|OC|DET|VCONN|_SEL)";

// ---------------------------------------------------------------- pin models

/// A V-I table at one corner (0 typ, 1 min, 2 max), NA rows dropped; current into the pin.
static std::optional<CURVE> curve( const std::vector<IBIS_IV>& t, int c )
{
    std::vector<std::pair<double, double>> rows;

    for( const IBIS_IV& e : t )
    {
        double i = std::isnan( e.I[c] ) ? e.I[0] : e.I[c];

        if( std::isfinite( e.V ) && std::isfinite( i ) )
            rows.push_back( { e.V, i } );
    }

    std::stable_sort( rows.begin(), rows.end(), []( auto& p, auto& q ) { return p.first < q.first; } );

    if( rows.size() < 2 )
        return std::nullopt;

    CURVE k;

    for( auto& [v, i] : rows )
    {
        k.V.push_back( v );
        k.I.push_back( i );
    }

    return k;
}


/// The table's current and slope at v (linear between rows, the end slopes beyond).
static void evalCurve( const CURVE& k, double v, double& cur, double& g )
{
    size_t n = k.V.size();
    size_t i = 0;

    if( v <= k.V[0] )
        i = 0;
    else if( v >= k.V[n - 1] )
        i = n - 2;
    else
    {
        size_t lo = 0, hi = n - 1;

        while( hi - lo > 1 )
        {
            size_t m = ( lo + hi ) >> 1;

            if( k.V[m] <= v )
                lo = m;
            else
                hi = m;
        }

        i = lo;
    }

    double dv = k.V[i + 1] - k.V[i];

    if( dv == 0 )
        dv = 1e-12;

    g = ( k.I[i + 1] - k.I[i] ) / dv;
    cur = k.I[i] + g * ( v - k.V[i] );
}


static const IBIS_FILE& parsed( const std::string& text )
{
    static std::map<std::string, std::shared_ptr<IBIS_FILE>> cache;
    static std::mutex                                        lock;
    std::lock_guard<std::mutex>                              g( lock );
    auto                                                     it = cache.find( text );

    if( it == cache.end() )
    {
        if( cache.size() >= 8 )
            cache.clear();

        it = cache.emplace( text, std::make_shared<IBIS_FILE>( ParseIbis( text ) ) ).first;
    }

    return *it->second;
}


PIN_MODEL DefaultPin( const std::string& name, const PIN_SPEC& s, const IFACE& iface )
{
    PIN_MODEL m;
    m.name = name;
    m.ibis = false;
    m.vdd = s.vdd ? *s.vdd : iface.vdd;
    double rise = s.rise_ns ? *s.rise_ns * 1e-9 / 0.8 : iface.rise;
    std::optional<double> odt = s.odt ? s.odt : iface.odt;
    m.ccomp = ( s.c_pf ? *s.c_pf : iface.c ) * 1e-12;
    m.rpkg = 0.2;
    m.lpkg = 1.5e-9;
    m.cpkg = 0.3e-12;
    m.ron = s.ron ? *s.ron : iface.ron;
    m.rise = rise;
    m.fall = rise;
    m.vih = s.vih ? *s.vih : iface.vih ? *iface.vih : 0.7 * m.vdd;
    m.vil = s.vil ? *s.vil : iface.vil ? *iface.vil : 0.3 * m.vdd;
    m.rref = 50;
    m.vref = m.vdd / 2;
    m.vmeas = m.vdd / 2;

    if( odt && *odt )
        m.odt = ODT{ *odt, s.odt_to ? *s.odt_to : iface.odtTo ? *iface.odtTo : m.vdd / 2 };

    m.type = "default";
    return m;
}


static std::string lower( std::string s )
{
    for( char& c : s )
        c = (char) std::tolower( (unsigned char) c );

    return s;
}


PIN_MODEL IbisPin( const std::string& name, const PIN_SPEC& s, const std::string& padNumber, const PIN_MODEL& fallback )
{
    const PIN_SPEC::IBIS& ib = *s.ibis;
    const IBIS_FILE&      f = parsed( ib.text );
    int                   c = s.corner == "min" ? 1 : s.corner == "max" ? 2 : 0;

    const IBIS_COMPONENT* comp = nullptr;

    if( !ib.component.empty() )
        for( const IBIS_COMPONENT& x : f.components )
            if( lower( x.name ) == lower( ib.component ) )
            {
                comp = &x;
                break;
            }

    if( !comp && !f.components.empty() )
        comp = &f.components[0];

    const IBIS_PIN* pin = nullptr;
    std::string     want = !ib.pin.empty() ? ib.pin : padNumber;

    if( comp )
        for( const IBIS_PIN& p : comp->pins )
            if( p.number == want )
            {
                pin = &p;
                break;
            }

    std::string modelName = !ib.model.empty() ? ib.model : pin ? pin->model : "";

    if( !modelName.empty() && f.selectors.count( modelName ) && !f.selectors.at( modelName ).empty() )
        modelName = f.selectors.at( modelName )[0];

    const IBIS_MODEL* model = nullptr;

    for( const IBIS_MODEL& x : f.models )
        if( lower( x.name ) == lower( modelName ) )
        {
            model = &x;
            break;
        }

    if( !model && modelName.empty() && !f.models.empty() )
        model = &f.models[0];

    if( !model )
        throw TOPOLOGY_ERROR( ( !ib.file.empty() ? ib.file : std::string( "the IBIS file" ) ) + " has no model "
                              + ( !modelName.empty() ? modelName : std::string( "(none named)" ) )
                              + ( comp ? " for pin " + want + " of " + comp->name : std::string() ) + "." );

    auto pick = [&]( const TMM& t ) { return std::isnan( t[c] ) ? t[0] : t[c]; };
    auto pkg = [&]( char k )
    {
        double v = !pin ? NAN : k == 'R' ? pin->R : k == 'L' ? pin->L : pin->C;

        if( std::isfinite( v ) )
            return v;

        return comp ? pick( k == 'R' ? comp->R : k == 'L' ? comp->L : comp->C ) : NAN;
    };

    double vdd = std::isfinite( pick( model->voltageRange ) ) ? pick( model->voltageRange ) : fallback.vdd;
    auto   ramp = [&]( const std::array<IBIS_DVDT, 3>& r )
    {
        const IBIS_DVDT& d = std::isfinite( r[c].dt ) ? r[c] : r[0];
        return std::isfinite( d.dt ) && d.dt > 0 ? d.dt / 0.6 : fallback.rise;
    };
    auto param = [&]( const char* k ) -> std::optional<double>
    {
        auto it = model->params.find( k );
        return it == model->params.end() ? std::nullopt : std::optional<double>( it->second );
    };

    PIN_MODEL pm;
    pm.name = name;
    pm.ibis = true;
    pm.vdd = vdd;
    pm.ccomp = std::isfinite( pick( model->cComp ) ) ? pick( model->cComp ) : fallback.ccomp;
    pm.rpkg = std::isfinite( pkg( 'R' ) ) ? pkg( 'R' ) : 0;
    pm.lpkg = std::isfinite( pkg( 'L' ) ) ? pkg( 'L' ) : 0;
    pm.cpkg = std::isfinite( pkg( 'C' ) ) ? pkg( 'C' ) : 0;
    pm.pullup = curve( model->pullup, c );
    pm.pulldown = curve( model->pulldown, c );
    pm.gndClamp = curve( model->gndClamp, c );
    pm.powerClamp = curve( model->powerClamp, c );
    pm.rise = ramp( model->rampR );
    pm.fall = ramp( model->rampF );
    pm.vih = s.vih ? *s.vih : param( "vinh" ) ? *param( "vinh" ) : fallback.vih;
    pm.vil = s.vil ? *s.vil : param( "vinl" ) ? *param( "vinl" ) : fallback.vil;
    pm.rref = param( "rref" ) ? *param( "rref" ) : 50;
    pm.vref = param( "vref" ) ? *param( "vref" ) : vdd / 2;
    pm.vmeas = param( "vmeas" ) ? *param( "vmeas" ) : vdd / 2;
    pm.odt = fallback.odt;
    pm.type = model->type;

    if( model->rising || model->falling )
        pm.notes.push_back( model->name
                            + ": the [Ramp] sets the edges (the V-T waveforms are not used for the switching here)." );

    return pm;
}


IFACE IfaceDefaults( const std::string& net )
{
    std::string u = Upper( Bare( net ) );
    std::string tail = u;
    size_t      cut = tail.find_last_of( "/." );

    if( cut != std::string::npos )
        tail = tail.substr( cut + 1 );

    // a memory bus net: by its name (DQ3, DQS0_P, MA4), or any bus pin under a DDR prefix or sheet
    bool ddrPrefix = Rx( u, R"((^|[/._-])(LP)?DDR\d?L?([_.-]|$)|SDRAM|DRAM)", false );
    bool bus = Rx( tail, R"(^(DQ\d|DQS|DM\d|MA\d|BA\d|BG\d))", false )
               || ( ddrPrefix
                    && Rx( tail,
                           R"(^(?:(?:LP)?DDR\d?L?_?|MEM_?)?(DQ\d+|DQS\w*|DM\d*|A\d+|MA\d+|BA\d|BG\d|RAS\W?N?|CAS\W?N?|WE\W?N?|CS\d*\W?N?|CKE\d*|ODT\d*|ACT\W?N?|PAR(ITY)?|CK\w*|CLK\w*)$)",
                           false ) );

    IFACE f;

    if( bus )
    {
        bool   ddr4 = Rx( u, "DDR4", false );
        double vdd = ddr4 ? 1.2 : Rx( u, "DDR2", false ) ? 1.8 : Rx( u, "DDR3L", false ) ? 1.35 : 1.5;
        bool   data = Rx( tail, R"(^(?:(?:LP)?DDR\d?L?_?|MEM_?)?(DQ|DM))", false );
        f.name = ddr4 ? "DDR4 POD12" : vdd == 1.8 ? "DDR2 SSTL18" : vdd == 1.35 ? "DDR3L SSTL135" : "DDR3 SSTL15";
        f.vdd = vdd;
        f.ron = 34;
        f.rise = 0.25e-9;
        f.c = 1.4;
        f.vih = vdd / 2 + ( ddr4 ? 0.1 : 0.175 );
        f.vil = vdd / 2 - ( ddr4 ? 0.1 : 0.175 );

        if( data )
            f.odt = ddr4 ? 48 : 60;

        f.odtTo = ddr4 ? vdd : vdd / 2;
        return f;
    }

    // Ethernet's MDI pairs: a voltage-mode line driver, about 1 V each way into 50 ohm, terminated at the far end
    if( Rx( tail, R"(MDI|TRD\d|TRX\d|TR\d_?[PN]|ETH\w*_(TX|RX|TD|RD)\w*[PN]$|^(TX|RX|TD|RD)\d?_?[PN]$)", false )
        && Rx( u, "ETH|MDI|TRD|TRX|PHY|LAN|RJ45", false ) )
    {
        f.name = "Ethernet MDI";
        f.vdd = 2;
        f.ron = 50;
        f.rise = 3e-9;
        f.c = 2;
        f.vih = 1.15;
        f.vil = 0.85;
        f.odt = 50;
        f.odtTo = 1;
        return f;
    }

    // a high-speed USB driver is 17.78 mA into its own 45 ohm: 0.8 V behind 45 ohm, the far end 45 ohm to ground
    if( Rx( u, R"(USB|_D[PN]$|_DP|_DM|(^|[^A-Z])D[+-]$|\dD[+-]$)", false ) && !Rx( u, USB_SLOW_RE, false ) )
    {
        f.name = "USB 2.0 HS";
        f.vdd = 0.8;
        f.ron = 45;
        f.rise = 0.5e-9;
        f.c = 2;
        f.vih = 0.25;
        f.vil = 0.15;
        f.odt = 45;
        f.odtTo = 0;
        return f;
    }

    if( Rx( u, "1V8|_18$", false ) )
    {
        f.name = "LVCMOS18";
        f.vdd = 1.8;
        f.ron = 40;
        f.rise = 0.8e-9;
        f.c = 3;
        return f;
    }

    f.name = "LVCMOS33";
    f.vdd = 3.3;
    f.ron = 30;
    f.rise = 1e-9;
    f.c = 3;
    return f;
}


const PIN_SPEC& SpecFor( const PIN_MODELS& models, const TPIN& p )
{
    static const PIN_SPEC none;

    for( const std::string& k : { p.name, Upper( p.name ), p.ref, std::string( "*" ) } )
    {
        auto it = models.find( k );

        if( it != models.end() )
            return it->second;
    }

    return none;
}


PIN_MODEL ModelFor( const TPIN& p, const PIN_SPEC& spec, const std::string& net, const std::string& corner )
{
    PIN_MODEL d = DefaultPin( p.name, spec, IfaceDefaults( net ) );

    if( !spec.ibis )
        return d;

    PIN_SPEC s = spec;

    if( s.corner.empty() )
        s.corner = corner;

    return IbisPin( p.name, s, p.padNumber, d );
}

// ---------------------------------------------------------------- the network and its solve

namespace
{

struct LINE
{
    int                 a, b;
    double              z;
    int                 n;
    std::vector<double> ra, rb;
};

enum class TWO_KIND
{
    R,
    C,
    RL
};

struct TWO
{
    int      a, b;
    TWO_KIND kind;
    double   v;
    double   L = 0;
    double   prev = 0;
};

struct RAIL
{
    int    a;
    double g, v;
};

struct EDGE_EVENT
{
    double t;
    bool   up;
};

struct STIMULUS
{
    std::vector<EDGE_EVENT> edges;
    bool                    startHigh = false;
};

enum class DEV_KIND
{
    DRIVER_TABLES,
    DRIVER_RON,
    RECEIVER_TABLES,
    RECEIVER_DIODES
};

struct DEV
{
    int              node;
    DEV_KIND         kind;
    const PIN_MODEL* m;
    const STIMULUS*  st;
};

struct CIRCUIT
{
    int                      n = 0;
    std::vector<std::string> labels;
    std::vector<LINE>        lines;
    std::vector<TWO>         twos;
    std::vector<RAIL>        rails;
    std::vector<DEV>         devs;
    std::map<std::string, int> dies;
};


/// The driver's pull-up weight at t: each edge ramps from where the last one had got to at its start.
double weight( const STIMULUS& st, double rise, double fall, double t )
{
    double v = st.startHigh ? 1 : 0, from = -INFINITY, rate = 1;
    int    dir = 0;

    auto at = [&]( double x )
    {
        return dir == 0 ? v : std::max( 0.0, std::min( 1.0, v + ( dir * ( x - from ) ) / rate ) );
    };

    for( const EDGE_EVENT& e : st.edges )
    {
        if( t <= e.t )
            break;

        v = at( e.t );
        from = e.t;
        dir = e.up ? 1 : -1;
        rate = e.up ? rise : fall;
    }

    return at( t );
}


void devEval( const DEV& d, double v, double t, double& cur, double& g )
{
    const PIN_MODEL& m = *d.m;
    double           vdd = m.vdd;
    double           a, b;
    cur = 0;
    g = 0;

    switch( d.kind )
    {
    case DEV_KIND::DRIVER_TABLES:
    {
        double ku = weight( *d.st, m.rise, m.fall, t ), kd = 1 - ku;

        if( m.pullup )
        {
            evalCurve( *m.pullup, vdd - v, a, b );
            cur += ku * a;
            g -= ku * b;
        }

        if( m.pulldown )
        {
            evalCurve( *m.pulldown, v, a, b );
            cur += kd * a;
            g += kd * b;
        }

        if( m.gndClamp )
        {
            evalCurve( *m.gndClamp, v, a, b );
            cur += a;
            g += b;
        }

        if( m.powerClamp )
        {
            evalCurve( *m.powerClamp, vdd - v, a, b );
            cur += a;
            g -= b;
        }

        return;
    }
    case DEV_KIND::DRIVER_RON:
    {
        double ron = m.ron && *m.ron ? *m.ron : 30;
        double vs = vdd * weight( *d.st, m.rise, m.fall, t );
        cur = ( v - vs ) / ron;
        g = 1 / ron;
        return;
    }
    case DEV_KIND::RECEIVER_TABLES:
        if( m.gndClamp )
        {
            evalCurve( *m.gndClamp, v, a, b );
            cur += a;
            g += b;
        }

        if( m.powerClamp )
        {
            evalCurve( *m.powerClamp, vdd - v, a, b );
            cur += a;
            g -= b;
        }

        return;
    case DEV_KIND::RECEIVER_DIODES:
        // diode clamps: off inside the rails, 5 ohm past 0.6 V beyond them
        if( v > vdd + 0.6 )
        {
            cur = ( v - vdd - 0.6 ) / 5;
            g = 0.2;
        }
        else if( v < -0.6 )
        {
            cur = ( v + 0.6 ) / 5;
            g = 0.2;
        }
        else
        {
            cur = 0;
            g = 1e-9;
        }

        return;
    }
}


DEV driverDev( const PIN_MODEL& m, int die, const STIMULUS& st )
{
    if( m.pullup || m.pulldown )
        return { die, DEV_KIND::DRIVER_TABLES, &m, &st };

    return { die, DEV_KIND::DRIVER_RON, &m, &st };
}


DEV receiverDev( const PIN_MODEL& m, int die )
{
    if( m.gndClamp || m.powerClamp )
        return { die, DEV_KIND::RECEIVER_TABLES, &m, nullptr };

    return { die, DEV_KIND::RECEIVER_DIODES, &m, nullptr };
}


struct HUNG
{
    const TPIN*      pin;
    const PIN_MODEL* model;
};


/// The circuit of a topology with a model on the driver pin and on each receiver pin.
CIRCUIT buildCircuit( const TOPOLOGY& t, double dt, const HUNG* driver, const std::vector<HUNG>& receivers,
                      const STIMULUS& st )
{
    CIRCUIT c;

    for( const TNODE& n : t.nodes )
        c.labels.push_back( n.label );

    c.n = (int) t.nodes.size();

    for( const TEDGE& e : t.edges )
    {
        if( !e.series )
        {
            int k = std::max( 1, (int) JsRound( e.td / dt ) );
            c.lines.push_back( { e.a, e.b, e.z0, k, std::vector<double>( k, 0.0 ), std::vector<double>( k, 0.0 ) } );
        }
        else if( e.C )
            c.twos.push_back( { e.a, e.b, TWO_KIND::C, *e.C } );
        else if( e.L )
            c.twos.push_back( { e.a, e.b, TWO_KIND::RL, e.R && *e.R ? *e.R : 0.01, *e.L } );
        else
            c.twos.push_back( { e.a, e.b, TWO_KIND::R, std::max( 0.01, e.R ? *e.R : 0 ) } );
    }

    double vMid = ( driver ? driver->model->vdd : 3.3 ) / 2;

    for( const TLOAD& l : t.loads )
    {
        // a large capacitor (an AC termination's) is a short at these speeds, charged to the signal's average level
        if( l.C && *l.C >= 1e-9 )
            c.rails.push_back( { l.node, 1 / 0.05, vMid } );
        else if( l.C )
            c.twos.push_back( { l.node, -1, TWO_KIND::C, *l.C } );
        else if( l.L )
            c.twos.push_back( { l.node, -1, TWO_KIND::RL, 0.05, *l.L } );
        else
            c.rails.push_back( { l.node, 1 / std::max( 0.01, l.R ? *l.R : 0 ), l.rail } );
    }

    auto hang = [&]( const TPIN& p, const PIN_MODEL& m, bool drive )
    {
        int die = c.n++;
        c.labels.push_back( p.name + " die" );
        c.dies[p.name] = die;
        c.twos.push_back( { die, -1, TWO_KIND::C, std::max( 1e-15, m.ccomp ) } );

        if( m.cpkg > 0 )
            c.twos.push_back( { p.node, -1, TWO_KIND::C, m.cpkg } );

        if( m.lpkg > 0 )
            c.twos.push_back( { die, p.node, TWO_KIND::RL, std::max( 1e-3, m.rpkg ), m.lpkg } );
        else
            c.twos.push_back( { die, p.node, TWO_KIND::R, std::max( 1e-3, m.rpkg ) } );

        c.devs.push_back( drive ? driverDev( m, die, st ) : receiverDev( m, die ) );

        // on-die termination is the receiver's (a driver's own termination is its output resistance)
        if( m.odt && !drive )
            c.rails.push_back( { die, 1 / m.odt->R, m.odt->to } );
    };

    if( driver )
        hang( *driver->pin, *driver->model, true );

    for( const HUNG& r : receivers )
        hang( *r.pin, *r.model, false );

    return c;
}


struct SIM
{
    std::vector<double>              t;
    std::vector<std::vector<double>> v;
};


/// Solve the circuit from t = -pre to t1 in steps of dt, recording the nodes asked for.
SIM transient( CIRCUIT& c, double dt, double pre, double t1, const std::vector<int>& record )
{
    // nodes joined by parts are solved together
    std::vector<int> parent( c.n );

    for( int i = 0; i < c.n; i++ )
        parent[i] = i;

    auto find = [&]( int i )
    {
        while( parent[i] != i )
        {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }

        return i;
    };

    for( const TWO& w : c.twos )
    {
        if( w.b >= 0 )
        {
            int x = find( w.a ), y = find( w.b );

            if( x != y )
                parent[y] = x;
        }
    }

    std::vector<int>              rootOrder;
    std::map<int, std::vector<int>> groups;

    for( int i = 0; i < c.n; i++ )
    {
        int r = find( i );

        if( !groups.count( r ) )
            rootOrder.push_back( r );

        groups[r].push_back( i );
    }

    std::vector<std::vector<int>> clusters;

    for( int r : rootOrder )
        clusters.push_back( groups[r] );

    std::vector<int> where( c.n ), pos( c.n );

    for( size_t k = 0; k < clusters.size(); k++ )
        for( size_t i = 0; i < clusters[k].size(); i++ )
        {
            where[clusters[k][i]] = (int) k;
            pos[clusters[k][i]] = (int) i;
        }

    struct LINE_END
    {
        LINE* line;
        int   end;
    };

    struct CL
    {
        std::vector<TWO*>     twos;
        std::vector<RAIL*>    rails;
        std::vector<DEV*>     devs;
        std::vector<LINE_END> lineEnds;
    };

    std::vector<CL> cl( clusters.size() );

    for( TWO& w : c.twos )
        cl[where[w.a]].twos.push_back( &w );

    for( RAIL& r : c.rails )
        cl[where[r.a]].rails.push_back( &r );

    for( DEV& d : c.devs )
        cl[where[d.node]].devs.push_back( &d );

    for( LINE& l : c.lines )
    {
        cl[where[l.a]].lineEnds.push_back( { &l, 0 } );
        cl[where[l.b]].lineEnds.push_back( { &l, 1 } );
    }

    std::vector<double> V( c.n, 0.0 );
    long long           steps = (long long) std::ceil( ( t1 + pre ) / dt );
    long long           keep = std::max<long long>( 1, (long long) std::ceil( steps / 4000.0 ) );
    long long           nrec = steps / keep + 1;
    SIM                 out;
    out.t.assign( nrec, 0.0 );
    out.v.assign( record.size(), std::vector<double>( nrec, 0.0 ) );
    long long           ri = 0;
    std::vector<double> J( c.n, 0.0 );

    std::vector<double> A, rhs, A0, r0, x, nx, a, y;

    auto solve = [&]( const std::vector<double>& M, const std::vector<double>& b, int m, std::vector<double>& xs )
    {
        xs.assign( m, 0.0 );

        if( m == 1 )
        {
            xs[0] = b[0] / M[0];
            return;
        }

        a = M;
        y = b;

        for( int p = 0; p < m; p++ )
        {
            int best = p;

            for( int r = p + 1; r < m; r++ )
                if( std::abs( a[r * m + p] ) > std::abs( a[best * m + p] ) )
                    best = r;

            if( best != p )
            {
                for( int cc = 0; cc < m; cc++ )
                    std::swap( a[p * m + cc], a[best * m + cc] );

                std::swap( y[p], y[best] );
            }

            double d = a[p * m + p];

            if( d == 0 )
                d = 1e-18;

            for( int r = p + 1; r < m; r++ )
            {
                double f = a[r * m + p] / d;

                if( f == 0 )
                    continue;

                for( int cc = p; cc < m; cc++ )
                    a[r * m + cc] -= f * a[p * m + cc];

                y[r] -= f * y[p];
            }
        }

        for( int p = m - 1; p >= 0; p-- )
        {
            double s = y[p];

            for( int cc = p + 1; cc < m; cc++ )
                s -= a[p * m + cc] * xs[cc];

            double d = a[p * m + p];
            xs[p] = s / ( d == 0 ? 1e-18 : d );
        }
    };

    for( long long k = 0; k <= steps; k++ )
    {
        double time = -pre + k * dt;
        std::fill( J.begin(), J.end(), 0.0 );

        for( LINE& l : c.lines )
        {
            int idx = (int) ( k % l.n );
            J[l.a] += l.rb[idx];
            J[l.b] += l.ra[idx];
        }

        for( size_t ci = 0; ci < clusters.size(); ci++ )
        {
            const std::vector<int>& g = clusters[ci];
            CL&                     q = cl[ci];
            int                     m = (int) g.size();
            A.assign( (size_t) m * m, 0.0 );
            rhs.assign( m, 0.0 );

            for( int i = 0; i < m; i++ )
            {
                rhs[i] = J[g[i]];
                A[i * m + i] = 1e-9;   // a node joined to nothing still has a value
            }

            for( const LINE_END& e : q.lineEnds )
            {
                int nd = e.end == 0 ? e.line->a : e.line->b;
                int i = pos[nd];
                A[i * m + i] += 1 / e.line->z;
            }

            for( const RAIL* r : q.rails )
            {
                int i = pos[r->a];
                A[i * m + i] += r->g;
                rhs[i] += r->g * r->v;
            }

            for( const TWO* w : q.twos )
            {
                int    i = pos[w->a], j = w->b >= 0 ? pos[w->b] : -1;
                double G, Ih;

                if( w->kind == TWO_KIND::R )
                {
                    G = 1 / w->v;
                    Ih = 0;
                }
                else if( w->kind == TWO_KIND::C )
                {
                    G = w->v / dt;
                    Ih = -G * w->prev;
                }
                else
                {
                    double lt = w->L / dt;
                    G = 1 / ( w->v + lt );
                    Ih = G * lt * w->prev;
                }

                // the current a to b is G (Va - Vb) + Ih
                A[i * m + i] += G;
                rhs[i] -= Ih;

                if( j >= 0 )
                {
                    A[j * m + j] += G;
                    A[i * m + j] -= G;
                    A[j * m + i] -= G;
                    rhs[j] += Ih;
                }
            }

            if( q.devs.empty() )
            {
                solve( A, rhs, m, x );

                for( int i = 0; i < m; i++ )
                    V[g[i]] = x[i];
            }
            else
            {
                A0 = A;
                r0 = rhs;
                x.assign( m, 0.0 );

                for( int i = 0; i < m; i++ )
                    x[i] = V[g[i]];

                for( int it = 0; it < 30; it++ )
                {
                    A = A0;
                    rhs = r0;

                    for( const DEV* d : q.devs )
                    {
                        int    i = pos[d->node];
                        double cur, gd;
                        devEval( *d, x[i], time, cur, gd );
                        double gg = std::max( gd, 1e-12 );
                        A[i * m + i] += gg;
                        rhs[i] -= cur - gg * x[i];
                    }

                    solve( A, rhs, m, nx );
                    double delta = 0;

                    for( int i = 0; i < m; i++ )
                    {
                        double d = nx[i] - x[i];

                        if( d > 0.5 )
                            d = 0.5;
                        else if( d < -0.5 )
                            d = -0.5;

                        x[i] += d;
                        delta = std::max( delta, std::abs( d ) );
                    }

                    if( delta < 1e-6 )
                        break;
                }

                for( int i = 0; i < m; i++ )
                    V[g[i]] = x[i];
            }

            // the parts' state for the next step
            for( TWO* w : q.twos )
            {
                double v = V[w->a] - ( w->b >= 0 ? V[w->b] : 0 );

                if( w->kind == TWO_KIND::C )
                    w->prev = v;
                else if( w->kind == TWO_KIND::RL )
                {
                    double lt = w->L / dt;
                    w->prev = ( v + lt * w->prev ) / ( w->v + lt );
                }
            }
        }

        for( LINE& l : c.lines )
        {
            int    idx = (int) ( k % l.n );
            double ja = l.rb[idx], jb = l.ra[idx];
            l.ra[idx] = 2 * V[l.a] / l.z - ja;
            l.rb[idx] = 2 * V[l.b] / l.z - jb;
        }

        if( time >= 0 && k % keep == 0 && ri < nrec )
        {
            out.t[ri] = time;

            for( size_t i = 0; i < record.size(); i++ )
                out.v[i][ri] = V[record[i]];

            ri++;
        }
    }

    out.t.resize( ri );

    for( auto& v : out.v )
        v.resize( ri );

    return out;
}


struct CROSSING
{
    std::optional<double> first, last;
    int                   count = 0;
};


/// Crossings of a level in [t0, t1): the first and the last.
CROSSING crossings( const std::vector<double>& t, const std::vector<double>& v, double lvl, double t0, double t1,
                    bool up )
{
    CROSSING c;

    for( size_t i = 1; i < t.size(); i++ )
    {
        if( t[i] < t0 || t[i - 1] >= t1 )
            continue;

        double a = v[i - 1] - lvl, b = v[i] - lvl;

        if( up ? a < 0 && b >= 0 : a > 0 && b <= 0 )
        {
            double x = t[i - 1] + ( t[i] - t[i - 1] ) * ( a / ( a - b ) );

            if( !c.first )
                c.first = x;

            c.last = x;
            c.count++;
        }
    }

    return c;
}


double peak( const std::vector<double>& t, const std::vector<double>& v, double t0, double t1, bool max )
{
    double r = max ? -INFINITY : INFINITY;

    for( size_t i = 0; i < t.size(); i++ )
        if( t[i] >= t0 && t[i] < t1 )
            r = max ? std::max( r, v[i] ) : std::min( r, v[i] );

    return r;
}


/// The time the driver's own pin, into its IBIS test load alone, crosses Vmeas after each edge.
void referenceTimes( const PIN_MODEL& m, const STIMULUS& st, double dt, double t1, std::optional<double>& rise,
                     std::optional<double>& fall )
{
    CIRCUIT c;
    c.n = 2;
    c.labels = { "pin", "die" };
    c.rails.push_back( { 0, 1 / m.rref, m.vref } );
    c.twos.push_back( { 1, -1, TWO_KIND::C, std::max( 1e-15, m.ccomp ) } );

    if( m.lpkg > 0 )
        c.twos.push_back( { 1, 0, TWO_KIND::RL, std::max( 1e-3, m.rpkg ), m.lpkg } );
    else
        c.twos.push_back( { 1, 0, TWO_KIND::R, std::max( 1e-3, m.rpkg ) } );

    if( m.cpkg > 0 )
        c.twos.push_back( { 0, -1, TWO_KIND::C, m.cpkg } );

    c.devs.push_back( driverDev( m, 1, st ) );
    SIM r = transient( c, dt, 2e-9, t1, { 0 } );
    const EDGE_EVENT& e1 = st.edges[0];
    bool              two = st.edges.size() > 1;
    rise = crossings( r.t, r.v[0], m.vmeas, e1.t, two ? st.edges[1].t : t1, true ).first;
    fall = two ? crossings( r.t, r.v[0], m.vmeas, st.edges[1].t, t1, false ).first : std::nullopt;
}


std::optional<double> ns( std::optional<double> s )
{
    if( !s )
        return std::nullopt;

    return JsRound( *s * 1e12 ) / 1000;
}


std::string optText( const std::optional<double>& v )
{
    return v ? Js( *v ) : "-";
}

} // namespace

// ---------------------------------------------------------------- the waveform answer

static void crosstalk( const PHYSICS& m, const TOPOLOGY& t, const TPIN& driver, const std::vector<TPIN>& rx,
                       const WAVE_OPTIONS& o, double dt, const PIN_MODEL& dm, WAVE_RESULT& out );


WAVE_RESULT SiWaveform( const PHYSICS& m, const WAVE_OPTIONS& o )
{
    TOPOLOGY                  t = NetTopology( m, o.net );
    ENDS                      ends = PickEnds( t, o.driver, o.receivers );
    const TPIN&               driver = ends.driver;
    WAVE_RESULT               out;
    std::vector<std::string>& notes = out.notes;
    notes = t.notes;
    std::vector<WAVE_FINDING>& findings = out.findings;
    std::set<int>             reach = Reached( t, driver.node );

    for( const TPIN& r : ends.receivers )
    {
        if( reach.count( r.node ) )
            continue;

        findings.push_back( { "error", "route.open",
                              r.name + " is not joined to " + driver.name
                                      + " by the routing: finish the route before simulating it.",
                              r.name, PT{ t.nodes[r.node].x, t.nodes[r.node].y } } );
    }

    std::vector<TPIN> rx;

    for( const TPIN& r : ends.receivers )
        if( reach.count( r.node ) )
            rx.push_back( r );

    PIN_MODEL              dm = ModelFor( driver, SpecFor( o.models, driver ), t.nets[0], o.corner );
    std::vector<PIN_MODEL> rmodels;

    for( const TPIN& p : rx )
        rmodels.push_back( ModelFor( p, SpecFor( o.models, p ), t.nets[0], o.corner ) );

    // an interface's default termination (USB's 45 ohm, DDR's ODT) is at one end only: the connector if there is
    // one, else the first chip; ESD parts, test points and the other receivers are loads without it
    {
        int keep = -1;

        for( size_t i = 0; i < rx.size() && keep < 0; i++ )
            if( rmodels[i].odt && !rmodels[i].ibis && rx[i].role == PIN_ROLE::CONNECTOR )
                keep = (int) i;

        for( size_t i = 0; i < rx.size() && keep < 0; i++ )
            if( rmodels[i].odt && !rmodels[i].ibis && rx[i].role == PIN_ROLE::CHIP )
                keep = (int) i;

        for( size_t i = 0; i < rx.size(); i++ )
            if( rmodels[i].odt && !rmodels[i].ibis && (int) i != keep )
                rmodels[i].odt.reset();
    }

    auto addNotes = [&]( const PIN_MODEL& x )
    {
        for( const std::string& n : x.notes )
            if( std::find( notes.begin(), notes.end(), n ) == notes.end() )
                notes.push_back( n );
    };

    addNotes( dm );

    for( const PIN_MODEL& x : rmodels )
        addNotes( x );

    double fastest = std::min( dm.rise, dm.fall );
    double dt = o.dt ? *o.dt : std::max( 0.5e-12, std::min( 5e-12, fastest / 50 ) );

    std::vector<std::optional<std::vector<PATH_STEP>>> paths;
    double                                             worst = 0;

    for( const TPIN& r : rx )
    {
        paths.push_back( PathBetween( t, driver.node, r.node ) );

        if( paths.back() )
            worst = std::max( worst, PathDelay( t, *paths.back() ).td );
    }

    double   settle = std::max( 4 * worst + 2 * std::max( dm.rise, dm.fall ), 2e-9 );
    double   half = o.freq ? 0.5 / *o.freq : std::max( settle, 3e-9 );
    STIMULUS st;
    st.edges = { { 0.2e-9, true }, { 0.2e-9 + half, false } };

    if( o.freq )
    {
        for( int k = 1; k < 4 && ( k * 2 + 1 ) * half < 60e-9; k++ )
        {
            st.edges.push_back( { 0.2e-9 + 2 * k * half, true } );
            st.edges.push_back( { 0.2e-9 + ( 2 * k + 1 ) * half, false } );
        }
    }

    double tEnd = o.duration ? *o.duration : st.edges.back().t + half;

    HUNG              dh{ &driver, &dm };
    std::vector<HUNG> rh;

    for( size_t i = 0; i < rx.size(); i++ )
        rh.push_back( { &rx[i], &rmodels[i] } );

    CIRCUIT          c = buildCircuit( t, dt, &dh, rh, st );
    std::vector<int> rec = { driver.node };

    for( const TPIN& r : rx )
        rec.push_back( r.node );

    // long enough for the line to settle at its low level before the first edge
    double pre = std::min( 20e-9, std::max( 4e-9, 12 * worst + 2e-9 ) );
    SIM    sim = transient( c, dt, pre, tEnd, rec );
    std::optional<double> refRise, refFall;
    referenceTimes( dm, st, dt, tEnd, refRise, refFall );
    double e1 = st.edges[0].t, e2 = st.edges[1].t;

    for( size_t i = 0; i < rx.size(); i++ )
    {
        const std::vector<double>& v = sim.v[i + 1];
        const std::vector<double>& T = sim.t;
        const PIN_MODEL&           mm = rmodels[i];
        PATH_DELAY                 pd = PathDelay( t, *paths[i] );
        double                     vdd = dm.vdd;
        CROSSING up = crossings( T, v, mm.vmeas > 0 ? std::min( mm.vih, std::max( mm.vil, ( mm.vih + mm.vil ) / 2 ) )
                                                    : vdd / 2,
                                 e1, e2, true );
        CROSSING dn = crossings( T, v, ( mm.vih + mm.vil ) / 2, e2, tEnd, false );
        double   vmax = peak( T, v, e1, e2, true ), vmin = peak( T, v, e2, tEnd, false );

        // the levels it settles at (a termination holds them inside the rails): overshoot is measured from them
        auto at_ = [&]( double x )
        {
            size_t k = 0;

            while( k + 1 < T.size() && T[k + 1] <= x )
                k++;

            return v[k];
        };

        double vHigh = std::min( vdd, at_( e2 - dt ) ), vLow = std::max( 0.0, at_( tEnd - dt ) );
        double span = std::max( 1e-3, vHigh - vLow );
        CROSSING ihUp = crossings( T, v, mm.vih, e1, e2, true );
        CROSSING ilDn = crossings( T, v, mm.vil, e2, tEnd, false );
        std::optional<double> ringUp, ringDn;

        if( ihUp.first )
            ringUp = peak( T, v, *ihUp.first + dt * 2, e2, false ) - mm.vih;

        if( ilDn.first )
            ringDn = mm.vil - peak( T, v, *ilDn.first + dt * 2, tEnd, true );

        CROSSING ilUp = crossings( T, v, mm.vil, e1, e2, true );

        // monotonic: no dip of more than 3 % of the swing between the low and the high threshold on the way up
        bool mono = true;

        if( ilUp.first && ihUp.last )
        {
            double hi = -INFINITY;

            for( size_t k = 0; k < T.size(); k++ )
            {
                if( T[k] < *ilUp.first || T[k] > *ihUp.last )
                    continue;

                hi = std::max( hi, v[k] );

                if( hi - v[k] > 0.03 * span )
                {
                    mono = false;
                    break;
                }
            }
        }

        // settling: the last time it is more than 5 % of the swing from where it ends up
        long long fi = -1;

        for( size_t k = 0; k < T.size(); k++ )
            if( T[k] >= e2 )
            {
                fi = (long long) k;
                break;
            }

        double fin = v[(size_t) std::max<long long>( 0, fi - 1 )];
        double last = e1;

        for( size_t k = 0; k < T.size() && T[k] < e2; k++ )
            if( T[k] > e1 && std::abs( v[k] - fin ) > 0.05 * span )
                last = T[k];

        std::optional<double> settleNs = last >= e2 - 2 * dt ? std::nullopt : ns( last - e1 );

        RX_RESULT res;
        res.pin = rx[i].name;
        res.model = mm.ibis ? "IBIS " + mm.type : IfaceDefaults( t.nets[0] ).name + " input (no model)";
        res.delayRise = up.first && refRise ? ns( *up.first - *refRise ) : std::nullopt;
        res.delayFall = dn.first && refFall ? ns( *dn.first - *refFall ) : std::nullopt;
        res.routeNs = *ns( pd.td );
        res.routeMm = JR2( pd.len );
        res.vias = pd.vias;
        res.overshoot = JR3( std::max( 0.0, vmax - vHigh ) );
        res.undershoot = JR3( std::max( 0.0, vLow - vmin ) );
        res.ringback = ringUp ? std::optional<double>( JR3( *ringUp ) ) : std::nullopt;
        res.ringbackFall = ringDn ? std::optional<double>( JR3( *ringDn ) ) : std::nullopt;
        res.settle = settleNs;
        res.monotonic = mono;
        res.vmax = JR3( vmax );
        res.vmin = JR3( vmin );
        res.ok = true;

        PT     at{ JR2( t.nodes[rx[i].node].x ), JR2( t.nodes[rx[i].node].y ) };
        auto   bad = [&]( const std::string& level, const std::string& rule, const std::string& text )
        {
            findings.push_back( { level, rule, text, rx[i].name, at } );

            if( level == "error" )
                res.ok = false;
        };
        const std::string& pn = rx[i].name;

        if( !up.first )
            bad( "error", "edge.no_switch",
                 pn + " never crosses its threshold on the rising edge (it reaches " + Js( JR2( vmax ) ) + " V of "
                         + Js( JR2( vdd ) ) + " V)." );

        if( !ihUp.first && up.first )
            bad( "error", "edge.vih",
                 pn + " does not reach VIH (" + Js( JR2( mm.vih ) ) + " V) on the rising edge: highest "
                         + Js( JR2( vmax ) ) + " V." );

        if( !ilDn.first && dn.first )
            bad( "error", "edge.vil",
                 pn + " does not fall below VIL (" + Js( JR2( mm.vil ) ) + " V): lowest " + Js( JR2( vmin ) ) + " V." );

        if( ringUp && *ringUp < 0 )
            bad( "error", "ringback",
                 pn + " rings back " + Js( JR2( -*ringUp ) )
                         + " V into the threshold band after crossing VIH: it can switch twice." );

        if( ringDn && *ringDn < 0 )
            bad( "error", "ringback",
                 pn + " rings back " + Js( JR2( -*ringDn ) )
                         + " V into the threshold band after crossing VIL on the falling edge." );

        double osLim = std::max( 0.15 * span, std::min( 0.3, 0.1 * vdd ) );

        if( vmax - vHigh > osLim )
            bad( "warning", "overshoot",
                 pn + " overshoots by " + Js( JR2( vmax - vHigh ) ) + " V ("
                         + Js( JsRound( ( vmax - vHigh ) / span * 100 ) )
                         + " % of the swing): a series resistor at the driver or a termination would tame it." );

        if( vLow - vmin > osLim )
            bad( "warning", "undershoot",
                 pn + " undershoots to " + Js( JR2( vmin ) ) + " V (" + Js( JsRound( ( vLow - vmin ) / span * 100 ) )
                         + " % of the swing)." );

        if( vmax > vdd + 0.5 || vmin < -0.5 )
            bad( "warning", "abs_max",
                 pn + " swings to " + Js( JR2( vmax ) ) + " / " + Js( JR2( vmin ) )
                         + " V, past the usual absolute maximum of the rail plus 0.5 V: the input's clamps carry the "
                           "excess." );

        if( !mono )
            bad( "warning", "monotonic",
                 pn + "'s rising edge is not monotonic through the threshold band (a stub or a load partway along)." );

        if( !settleNs && up.first )
            bad( "warning", "settle", pn + " is still ringing (more than 5 % of the swing) when the next edge comes." );

        out.receivers.push_back( res );
    }

    // the lines the net is made of, and its stubs: line ends that lead to nothing
    std::map<int, int> deg;

    for( const TEDGE& e : t.edges )
    {
        deg[e.a]++;
        deg[e.b]++;
    }

    std::set<int> pinNodes;

    for( const TPIN& p : t.pins )
        pinNodes.insert( p.node );

    for( const TLOAD& l : t.loads )
        pinNodes.insert( l.node );

    for( const TEDGE& e : t.edges )
    {
        if( e.series )
            continue;

        bool ea = deg[e.a] == 1 && !pinNodes.count( e.a ), eb = deg[e.b] == 1 && !pinNodes.count( e.b );

        if( !ea && !eb )
            continue;

        out.stubs.push_back( { t.nodes[deg[e.a] == 1 ? e.a : e.b].label, JR3( e.len ), JsRound( e.td * 1e13 ) / 10,
                               JsRound( e.z0 * 10 ) / 10 } );
    }

    for( const WAVE_RESULT::STUB& s : out.stubs )
        if( s.tdPs > std::min( dm.rise, dm.fall ) * 1e12 / 6 )
            findings.push_back( { "warning", "stub",
                                  "A " + Js( s.len ) + " mm stub (" + Js( s.tdPs ) + " ps) at " + s.at
                                          + " is longer than a sixth of the edge: it shows as a step on the edge.",
                                  "", std::nullopt } );

    // the impedance along the way: a step of more than 15 % is a reflection
    {
        double lo = INFINITY, hi = -INFINITY;
        bool   any = false;

        for( const TEDGE& e : t.edges )
        {
            if( e.what != "track" )
                continue;

            any = true;
            lo = std::min( lo, e.z0 );
            hi = std::max( hi, e.z0 );
        }

        if( any && hi / lo > 1.3 )
            findings.push_back( { "note", "impedance.step",
                                  "The tracks of the net range from " + Js( JsRound( lo ) ) + " to " + Js( JsRound( hi ) )
                                          + " Ω (different widths or layers): each step reflects "
                                          + Js( JsRound( ( hi - lo ) / ( hi + lo ) * 100 ) ) + " %.",
                                  "", std::nullopt } );
    }

    // crosstalk
    if( o.crosstalk && !rx.empty() )
    {
        crosstalk( m, t, driver, rx, o, dt, dm, out );

        for( const XTALK_RESULT& x : out.crosstalk )
        {
            double pct = x.atReceiverMv / ( dm.vdd * 1000 ) * 100;
            std::string body = " puts " + Js( JsRound( x.atReceiverMv ) ) + " mV (" + Js( JsRound( pct ) );

            if( pct > 10 )
                findings.push_back( { "error", "crosstalk",
                                      x.aggressor + body + " % of the swing) on the receiver over " + Js( x.coupledMm )
                                              + " mm at " + Js( x.gapMm ) + " mm on " + x.layer
                                              + ": move it to 3 widths away or route a ground between.",
                                      "", x.at } );
            else if( pct > 5 )
                findings.push_back( { "warning", "crosstalk",
                                      x.aggressor + body + " %) on the receiver over " + Js( x.coupledMm ) + " mm at "
                                              + Js( x.gapMm ) + " mm on " + x.layer + ".",
                                      "", x.at } );
        }

        if( !out.crosstalk.empty() )
        {
            double sum = 0;

            for( const XTALK_RESULT& x : out.crosstalk )
                sum += x.atReceiverMv;

            for( RX_RESULT& r : out.receivers )
                r.crosstalkMv = JsRound( sum );
        }
    }

    auto pick = []( const std::vector<double>& arr, double scale )
    {
        size_t              n = arr.size();
        size_t              step = std::max<size_t>( 1, n / 600 );
        std::vector<double> o2;

        for( size_t i = 0; i < n; i += step )
            o2.push_back( JsRound( arr[i] * scale * 1e4 ) / 1e4 );

        return o2;
    };

    for( const TEDGE& e : t.edges )
        if( !e.series )
            out.lines.push_back( { e.what, e.layer, JR3( e.len ), JsRound( e.z0 * 10 ) / 10,
                                   JsRound( e.td * 1e13 ) / 10 } );

    {
        std::vector<std::pair<int, std::string>> ends;

        for( const TPIN& r : rx )
            ends.emplace_back( r.node, r.name );

        out.sections = NetSections( t, driver.node, ends );
    }

    if( !dm.ibis )
        notes.push_back( driver.name + " has no IBIS model: it is a " + IfaceDefaults( t.nets[0] ).name + " driver ("
                         + Js( JR2( dm.vdd ) ) + " V, " + Js( dm.ron ? *dm.ron : 30 ) + " Ω, "
                         + Js( JR2( dm.rise * 0.8 * 1e9 ) )
                         + " ns edge). Give it its part's IBIS file for its own tables." );

    notes.push_back( "Lines are lossless here (on a board their loss is small at these edges); the channel analysis "
                     "adds conductor and dielectric loss." );

    out.net = Bare( t.nets[0] );

    for( const std::string& n : t.nets )
        out.nets.push_back( Bare( n ) );

    out.driver.pin = driver.name;
    out.driver.model = dm.ibis ? "IBIS " + dm.type : IfaceDefaults( t.nets[0] ).name;
    out.driver.vdd = dm.vdd;
    out.driver.ron = dm.ron;
    out.driver.rise = JR3( dm.rise * 1e9 );
    out.driver.fall = JR3( dm.fall * 1e9 );
    out.driver.source = dm.ibis ? "ibis" : "default";

    out.waves.t = pick( sim.t, 1e9 );
    out.waves.series.push_back( { driver.name + " (driver)", pick( sim.v[0], 1 ), true } );

    for( size_t i = 0; i < rx.size(); i++ )
        out.waves.series.push_back( { rx[i].name, pick( sim.v[i + 1], 1 ), false } );

    out.waves.vih = !rmodels.empty() ? rmodels[0].vih : dm.vih;
    out.waves.vil = !rmodels.empty() ? rmodels[0].vil : dm.vil;
    out.waves.vdd = dm.vdd;
    out.ok = std::none_of( findings.begin(), findings.end(), []( const WAVE_FINDING& f ) { return f.level == "error"; } );
    out.dtPs = JsRound( dt * 1e13 ) / 10;
    return out;
}


/// The aggressors' noise on the victim (weak coupling: each aggressor's own simulated edge at the run).
static void crosstalk( const PHYSICS& m, const TOPOLOGY& t, const TPIN& driver, const std::vector<TPIN>& rx,
                       const WAVE_OPTIONS& o, double dt, const PIN_MODEL& dm, WAVE_RESULT& out )
{
    std::vector<std::string> notes;
    RUN_OPTIONS              ro;
    ro.only = o.aggressors;
    ro.hasOnly = o.hasAggressors;
    std::vector<COUPLED_RUN> runs = CoupledRuns( m, t.nets, ro );

    std::vector<std::string>                         aggOrder;
    std::map<std::string, std::vector<COUPLED_RUN>> byNet;

    for( const COUPLED_RUN& r : runs )
    {
        if( !byNet.count( r.aggressor ) )
            aggOrder.push_back( r.aggressor );

        byNet[r.aggressor].push_back( r );
    }

    auto score = [&]( const std::string& a )
    {
        double s = 0;

        for( const COUPLED_RUN& r : byNet[a] )
            s += r.len / ( 1 + r.gap );

        return s;
    };

    std::stable_sort( aggOrder.begin(), aggOrder.end(),
                      [&]( const std::string& p, const std::string& q ) { return score( q ) - score( p ) < 0; } );

    if( (int) aggOrder.size() > ( o.maxAggressors ? *o.maxAggressors : 6 ) )
        aggOrder.resize( std::max( 0, o.maxAggressors ? *o.maxAggressors : 6 ) );

    if( aggOrder.empty() )
        return;

    auto nearest = []( const TOPOLOGY& tp, const PT& p )
    {
        int    b = 0;
        double d = INFINITY;

        for( size_t i = 0; i < tp.nodes.size(); i++ )
        {
            double x = std::hypot( tp.nodes[i].x - p.x, tp.nodes[i].y - p.y );

            if( x < d )
            {
                d = x;
                b = (int) i;
            }
        }

        return b;
    };

    auto delayTo = []( const TOPOLOGY& tp, int from, int to )
    {
        auto p = PathBetween( tp, from, to );
        return p ? PathDelay( tp, *p ).td : INFINITY;
    };

    std::vector<XTALK_RESULT>& list = out.crosstalk;
    double                     tEnd = 6e-9;
    std::vector<double>        sum, tAxis;
    bool                       haveSum = false;
    double                     rxDelay = INFINITY;

    for( const TPIN& r : rx )
        rxDelay = std::min( rxDelay, delayTo( t, driver.node, r.node ) );

    for( const std::string& agg : aggOrder )
    {
        const std::vector<COUPLED_RUN>& rs = byNet[agg];
        TOPOLOGY                        at;

        try
        {
            at = NetTopology( m, agg, false );
        }
        catch( const ANALYSIS_ERROR& )
        {
            continue;
        }

        ENDS ends;

        try
        {
            ends = PickEnds( at );
        }
        catch( const ANALYSIS_ERROR& )
        {
            notes.push_back( Bare( agg )
                             + " runs beside the net but has no pin to drive it from: left out of the crosstalk." );
            continue;
        }

        PIN_MODEL              am = ModelFor( ends.driver, SpecFor( o.models, ends.driver ), agg, o.corner );
        std::set<int>          areach = Reached( at, ends.driver.node );
        std::vector<TPIN>      arx;
        std::vector<PIN_MODEL> ams;

        for( const TPIN& p : ends.receivers )
            if( areach.count( p.node ) )
                arx.push_back( p );

        for( const TPIN& p : arx )
            ams.push_back( ModelFor( p, SpecFor( o.models, p ), agg, o.corner ) );

        STIMULUS st;
        st.edges = { { 0.2e-9, true } };

        // one simulation of the aggressor, recording its upstream end of every run
        std::vector<const COUPLED_RUN*> use;
        int                             cap = std::max( 0, std::min( 3, 12 - (int) list.size() ) );

        for( const COUPLED_RUN& r : rs )
            if( r.trace && (int) use.size() < cap )
                use.push_back( &r );

        if( use.empty() )
            continue;

        std::vector<bool> aUps;
        std::vector<int>  upNodes;

        for( const COUPLED_RUN* run : use )
        {
            int  na = nearest( at, run->at ), nb = nearest( at, run->to );
            bool aUp = delayTo( at, ends.driver.node, na ) <= delayTo( at, ends.driver.node, nb );
            aUps.push_back( aUp );
            upNodes.push_back( aUp ? na : nb );
        }

        HUNG              dh{ &ends.driver, &am };
        std::vector<HUNG> rh;

        for( size_t i = 0; i < arx.size(); i++ )
            rh.push_back( { &arx[i], &ams[i] } );

        CIRCUIT c = buildCircuit( at, dt, &dh, rh, st );
        SIM     sim = transient( c, dt, 1e-9, tEnd, upNodes );

        for( size_t ri = 0; ri < use.size(); ri++ )
        {
            const COUPLED_RUN& run = *use[ri];
            bool               aUp = aUps[ri];
            const TRACE&       tr = *run.trace;
            COUPLING           cpl = Coupling( tr, ( run.w + run.wa ) / 2, std::max( 0.02, run.gap ) );
            const std::vector<double>& va = sim.v[ri];
            const std::vector<double>& T = sim.t;
            size_t                     n = T.size();
            double                     step = T.size() > 1 ? T[1] - T[0] : dt;
            double ee = tr.stripline ? tr.er : ( tr.er + 1 ) / 2 + ( tr.er - 1 ) / 2 / std::sqrt( 1 + 12 * tr.h / run.w );
            double tdc = run.len * std::sqrt( ee ) / C_MM_S;
            long long k2 = std::max( 1LL, (long long) JsRound( 2 * tdc / step ) );
            long long k1 = std::max( 1LL, (long long) JsRound( tdc / step ) );
            std::vector<double> next( n, 0.0 ), fext( n, 0.0 );

            for( size_t i = 0; i < n; i++ )
            {
                next[i] = cpl.kb * ( va[i] - ( (long long) i >= k2 ? va[i - k2] : va[0] ) );
                long long j = (long long) i - k1;
                fext[i] = j > 0 ? cpl.kf * tdc * ( va[j] - va[j - 1] ) / step : 0;
            }

            // which of the two reaches the victim's receiver: the far-end wave runs on with the aggressor
            int  vn1 = nearest( t, run.at ), vn2 = nearest( t, run.to );
            bool vUp = delayTo( t, driver.node, vn1 ) <= delayTo( t, driver.node, vn2 );
            const std::vector<double>& toRx = vUp == aUp ? fext : next;

            // an unterminated (CMOS) input doubles the arriving wave; one with on-die termination about matches it
            PIN_MODEL rxm = ModelFor( rx[0], SpecFor( o.models, rx[0] ), t.nets[0], o.corner );
            double    gain = rxm.odt ? 1 : 2;
            auto      pk = []( const std::vector<double>& a )
            {
                double s = 0;

                for( double x : a )
                    s = std::max( s, std::abs( x ) );

                return s * 1000;
            };

            double       atRx = pk( toRx ) * gain;
            XTALK_RESULT x;
            x.aggressor = Bare( agg );
            x.layer = run.layer;
            x.coupledMm = run.len;
            x.gapMm = run.gap;
            x.kb = JR3( cpl.kb );
            x.kf = JR3( cpl.kf );
            x.nextMv = JsRound( pk( next ) );
            x.fextMv = JsRound( pk( fext ) );
            x.atReceiverMv = JsRound( atRx );
            x.at = { JR2( run.at.x ), JR2( run.at.y ) };
            list.push_back( x );

            if( !haveSum )
            {
                sum.assign( n, 0.0 );
                tAxis = T;
                haveSum = true;
            }

            if( std::isfinite( rxDelay ) )
            {
                long long shift = (long long) JsRound( rxDelay / step );

                for( size_t i = 0; i < std::min( n, sum.size() ); i++ )
                {
                    long long j = (long long) i - shift;

                    if( j >= 0 )
                        sum[i] += gain * toRx[j];
                }
            }
        }
    }

    if( !list.empty() )
    {
        std::set<std::string> aggs;

        for( const XTALK_RESULT& x : list )
            aggs.insert( x.aggressor );

        bool many = list.size() > 1;
        notes.push_back( "Crosstalk: " + std::to_string( list.size() ) + " coupled run" + ( many ? "s" : "" ) + " from "
                         + std::to_string( aggs.size() ) + " aggressor net" + ( many ? "s" : "" )
                         + ", every aggressor switching at once (the worst case); the victim's driver holds it low." );
    }

    if( haveSum )
    {
        size_t step = std::max<size_t>( 1, sum.size() / 600 );
        out.xtalkWave = true;

        for( size_t i = 0; i < sum.size(); i += step )
        {
            out.xtalkT.push_back( JsRound( tAxis[i] * 1e13 ) / 1e4 );
            out.xtalkV.push_back( JsRound( sum[i] * 1e5 ) / 1e5 );
        }
    }

    std::stable_sort( list.begin(), list.end(),
                      []( const XTALK_RESULT& p, const XTALK_RESULT& q ) { return q.atReceiverMv - p.atReceiverMv < 0; } );

    out.notes.insert( out.notes.end(), notes.begin(), notes.end() );
}


std::vector<std::string> WaveSummary( const WAVE_RESULT& r )
{
    std::vector<std::string> out;
    size_t                   n = r.receivers.size();
    out.push_back( r.driver.pin + " drives " + std::to_string( n ) + " receiver" + ( n == 1 ? "" : "s" ) + " over "
                   + std::to_string( r.lines.size() ) + " line sections (" + r.driver.model + ", "
                   + Js( r.driver.rise ) + " ns edge)." );

    for( const RX_RESULT& x : r.receivers )
        out.push_back( x.pin + ": delay " + optText( x.delayRise ) + " / " + optText( x.delayFall ) + " ns, overshoot "
                       + Js( x.overshoot ) + " V, undershoot " + Js( x.undershoot ) + " V, ringback margin "
                       + optText( x.ringback ) + " V" + ( x.settle ? ", settles in " + Js( *x.settle ) + " ns" : "" )
                       + "." );

    if( !r.crosstalk.empty() )
        out.push_back( "Crosstalk: worst " + Js( r.crosstalk[0].atReceiverMv ) + " mV from " + r.crosstalk[0].aggressor
                       + "; all together "
                       + Js( !r.receivers.empty() && r.receivers[0].crosstalkMv ? *r.receivers[0].crosstalkMv : 0 )
                       + " mV." );

    int e = 0, w = 0;

    for( const WAVE_FINDING& f : r.findings )
    {
        e += f.level == "error";
        w += f.level == "warning";
    }

    out.push_back( e || w ? std::to_string( e ) + " error" + ( e == 1 ? "" : "s" ) + ", " + std::to_string( w )
                                    + " warning" + ( w == 1 ? "" : "s" ) + "."
                          : "Clean edges at every receiver." );
    return out;
}

} // namespace ANALYSIS
