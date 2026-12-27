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

#include "point_probe.h"

#include "design_inputs.h"
#include "ir_drop.h"
#include "si_check.h"
#include "si_topology.h"
#include "thermal_map.h"

#include <analysis/net_states.h>

#include <algorithm>
#include <cmath>
#include <optional>
#include <regex>
#include <set>

#include <board.h>
#include <footprint.h>
#include <kiid.h>
#include <pad.h>
#include <pcb_track.h>
#include <zone.h>

using nlohmann::json;

namespace ANALYSIS
{

namespace
{

constexpr double C_M_S = 299792458.0;   ///< the speed of light, m/s
constexpr double RISE_K = 10;           ///< the temperature rise the current limit is given for


/// The flat, display-ready rows of the answer.
struct VALUES
{
    json rows = json::array();

    void Add( const char* aGroup, const std::string& aName, const json& aValue, const std::string& aUnit,
              const std::string& aFrom, bool aEstimated, const std::string& aNote = std::string() )
    {
        if( aValue.is_number() && !std::isfinite( aValue.get<double>() ) )
            return;

        json r = { { "group", aGroup }, { "name", aName }, { "value", aValue }, { "unit", aUnit }, { "from", aFrom },
                   { "estimated", aEstimated } };

        if( !aNote.empty() )
            r["note"] = aNote;

        rows.push_back( r );
    }
};


double numOr( const json& r, const char* k, double d )
{
    auto it = r.find( k );
    return it != r.end() && it->is_number() ? it->get<double>() : d;
}


std::vector<std::string> strings( const json& r, const char* k )
{
    std::vector<std::string> out;
    auto                     it = r.find( k );

    if( it == r.end() )
        return out;

    if( it->is_string() )
        out.push_back( it->get<std::string>() );
    else if( it->is_array() )
        for( const json& e : *it )
            if( e.is_string() )
                out.push_back( e.get<std::string>() );

    return out;
}


json fin( double v )
{
    return std::isfinite( v ) ? json( v ) : json( nullptr );
}


double segDist( double x, double y, double x1, double y1, double x2, double y2, double& u )
{
    double dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
    u = l2 > 1e-18 ? std::clamp( ( ( x - x1 ) * dx + ( y - y1 ) * dy ) / l2, 0.0, 1.0 ) : 0;
    return std::hypot( x - ( x1 + u * dx ), y - ( y1 + u * dy ) );
}


bool padHit( const PHYSICS& m, int pi, int li, double x, double y )
{
    const PHYS_PAD& p = m.pads[pi];

    if( li < 0 || li >= (int) p.on.size() || !p.on[li] )
        return false;

    const RINGS& r = m.PadRings( pi, li );

    if( !r.empty() )
        return InRings( r, x, y );

    // no outline to test (a board read without its PAD objects): the pad's larger side round its centre
    double half = std::max( p.w, p.h ) / 2;
    return std::abs( x - p.x ) <= half && std::abs( y - p.y ) <= half;
}


bool viaOn( const PHYS_VIA& v, int li )
{
    return std::find( v.layers.begin(), v.layers.end(), li ) != v.layers.end();
}


/// The fill on a layer under a point, nullptr when there is none.
const PHYS_FILL* fillAt( const PHYSICS& m, int li, double x, double y, const std::string* aNet = nullptr )
{
    for( const PHYS_FILL& f : m.fills )
    {
        if( f.li == li && ( !aNet || f.net == *aNet ) && InRings( f.rings, x, y ) )
            return &f;
    }

    return nullptr;
}


double cuThick( const PHYSICS& m, int li )
{
    const CU_LAYER* c = li >= 0 && li < (int) m.copper.size() ? m.stack.Cu( m.copper[li].name ) : nullptr;
    return c && c->t > 0 ? c->t : 0.035;
}


bool innerLayer( const PHYSICS& m, int li )
{
    return li > 0 && li < (int) m.copper.size() - 1;
}


/// er_eff of a line on a trace (si_topology.cpp's eeffOf, so the delay here is the topology's).
double eeffOf( const TRACE& tr, double w )
{
    if( tr.stripline )
        return tr.er;

    double u = w / std::max( tr.h, 1e-3 );
    return ( tr.er + 1 ) / 2 + ( tr.er - 1 ) / 2 / std::sqrt( 1 + 12 / u );
}


// ---------------------------------------------------------------- the item under the point

struct HIT
{
    std::string type = "board";   ///< track, arc, via, pad, zone, board
    int         idx = -1;         ///< into tracks, vias, pads or fills
    int         li = 0;
    std::string net, uuid;
    PT          p;                ///< the point, on the item's centre line for a track
    double      u = 0;            ///< along a track
    double      dist = 0;
};


std::optional<HIT> hitOn( const PHYSICS& m, int li, double x, double y )
{
    for( size_t i = 0; i < m.pads.size(); i++ )
    {
        if( padHit( m, (int) i, li, x, y ) )
        {
            HIT h;
            h.type = "pad";
            h.idx = (int) i;
            h.li = li;
            h.net = m.pads[i].net;
            h.p = { x, y };
            return h;
        }
    }

    for( size_t i = 0; i < m.vias.size(); i++ )
    {
        const PHYS_VIA& v = m.vias[i];

        if( viaOn( v, li ) && std::hypot( x - v.x, y - v.y ) <= v.size / 2 )
        {
            HIT h;
            h.type = "via";
            h.idx = (int) i;
            h.li = li;
            h.net = v.net;
            h.p = { x, y };
            return h;
        }
    }

    std::optional<HIT> best;

    for( size_t i = 0; i < m.tracks.size(); i++ )
    {
        const PHYS_TRACK& t = m.tracks[i];

        if( t.li != li )
            continue;

        double u, d;
        PT     q;
        t.Nearest( x, y, u, q, d );

        if( d <= t.w / 2 && ( !best || d < best->dist ) )
        {
            HIT h;
            h.type = t.arc ? "arc" : "track";
            h.idx = (int) i;
            h.li = li;
            h.net = t.net;
            h.p = q;
            h.u = u;
            h.dist = d;
            best = h;
        }
    }

    if( best )
        return best;

    for( size_t i = 0; i < m.fills.size(); i++ )
    {
        const PHYS_FILL& f = m.fills[i];

        if( f.li == li && InRings( f.rings, x, y ) )
        {
            HIT h;
            h.type = "zone";
            h.idx = (int) i;
            h.li = li;
            h.net = f.net;
            h.p = { x, y };
            return h;
        }
    }

    return std::nullopt;
}


int copperIndexOf( const PHYSICS& m, PCB_LAYER_ID aId )
{
    for( size_t i = 0; i < m.copper.size(); i++ )
        if( m.copper[i].id == aId )
            return (int) i;

    return -1;
}


/// PHYSICS::tracks lists the board's tracks and arcs in the board's order, the vias and the tracks off its copper
/// left out (ReadBoard): the same walk gives each its KIID.
std::string trackUuid( const PHYSICS& m, int aTrack )
{
    if( !m.board )
        return "";

    int n = 0;

    for( PCB_TRACK* t : m.board->Tracks() )
    {
        if( t->Type() == PCB_VIA_T || copperIndexOf( m, t->GetLayer() ) < 0 )
            continue;

        if( n++ == aTrack )
            return t->m_Uuid.AsStdString();
    }

    return "";
}


std::string zoneUuid( const PHYSICS& m, const HIT& h )
{
    if( !m.board || h.li < 0 || h.li >= (int) m.copper.size() )
        return "";

    PCB_LAYER_ID layer = m.copper[h.li].id;
    VECTOR2I     at( pcbIUScale.mmToIU( h.p.x ), pcbIUScale.mmToIU( h.p.y ) );

    for( ZONE* z : m.board->Zones() )
    {
        std::string net = z->GetNetCode() > 0 ? z->GetNetname().ToStdString() : std::string();

        if( net == h.net && z->IsOnLayer( layer ) && z->HitTestFilledArea( layer, at ) )
            return z->m_Uuid.AsStdString();
    }

    return "";
}


/// The item a request names by its KIID, as a hit at (x, y) on it (or on the point of it nearest).
std::optional<HIT> hitOfItem( const PHYSICS& m, const std::string& aUuid, int aLayer, double x, double y,
                              std::vector<std::string>& notes )
{
    if( !m.board )
    {
        notes.push_back( "The item " + aUuid + " is not looked up here (no board); the point is used instead." );
        return std::nullopt;
    }

    BOARD_ITEM* item = m.board->ResolveItem( KIID( aUuid ), true );

    if( !item )
    {
        notes.push_back( "There is no item " + aUuid + " on the board; the point is used instead." );
        return std::nullopt;
    }

    if( item->Type() == PCB_VIA_T )
    {
        for( size_t i = 0; i < m.vias.size(); i++ )
        {
            if( m.vias[i].id == aUuid )
            {
                HIT h;
                h.type = "via";
                h.idx = (int) i;
                h.li = aLayer >= 0 && viaOn( m.vias[i], aLayer ) ? aLayer
                                                                : ( m.vias[i].layers.empty() ? 0 : m.vias[i].layers.front() );
                h.net = m.vias[i].net;
                h.p = { m.vias[i].x, m.vias[i].y };

                if( std::hypot( x - h.p.x, y - h.p.y ) <= m.vias[i].size / 2 )
                    h.p = { x, y };

                h.uuid = aUuid;
                return h;
            }
        }
    }

    if( item->Type() == PCB_PAD_T )
    {
        for( size_t i = 0; i < m.pads.size(); i++ )
        {
            if( m.pads[i].pad != item )
                continue;

            HIT h;
            h.type = "pad";
            h.idx = (int) i;
            h.li = -1;

            if( aLayer >= 0 && aLayer < (int) m.pads[i].on.size() && m.pads[i].on[aLayer] )
                h.li = aLayer;

            for( int l = 0; h.li < 0 && l < (int) m.pads[i].on.size(); l++ )
                if( m.pads[i].on[l] )
                    h.li = l;

            h.li = std::max( 0, h.li );
            h.net = m.pads[i].net;
            h.p = padHit( m, (int) i, h.li, x, y ) ? PT{ x, y } : PT{ m.pads[i].x, m.pads[i].y };
            h.uuid = aUuid;
            return h;
        }
    }

    if( item->Type() == PCB_TRACE_T || item->Type() == PCB_ARC_T )
    {
        int n = 0;

        for( PCB_TRACK* t : m.board->Tracks() )
        {
            if( t->Type() == PCB_VIA_T || copperIndexOf( m, t->GetLayer() ) < 0 )
                continue;

            if( t == item && n < (int) m.tracks.size() )
            {
                const PHYS_TRACK& pt = m.tracks[n];
                HIT               h;
                h.type = pt.arc ? "arc" : "track";
                h.idx = n;
                h.li = pt.li;
                h.net = pt.net;
                pt.Nearest( x, y, h.u, h.p, h.dist );
                h.uuid = aUuid;
                return h;
            }

            n++;
        }
    }

    if( item->Type() == PCB_ZONE_T )
    {
        ZONE*       z = static_cast<ZONE*>( item );
        std::string net = z->GetNetCode() > 0 ? z->GetNetname().ToStdString() : std::string();

        for( size_t i = 0; i < m.fills.size(); i++ )
        {
            const PHYS_FILL& f = m.fills[i];

            if( f.net == net && ( aLayer < 0 || f.li == aLayer ) && z->IsOnLayer( m.copper[f.li].id )
                && InRings( f.rings, x, y ) )
            {
                HIT h;
                h.type = "zone";
                h.idx = (int) i;
                h.li = f.li;
                h.net = net;
                h.p = { x, y };
                h.uuid = aUuid;
                return h;
            }
        }
    }

    notes.push_back( "The item " + aUuid + " is not copper under the point; the point is used instead." );
    return std::nullopt;
}


// ---------------------------------------------------------------- the stackup at the point

struct REF
{
    std::string layer, net;
    int         li = -1;
    double      h = 0;
};


struct STACK_HERE
{
    std::optional<TRACE> tr;
    std::vector<REF>     refs;   ///< nearest first
    double               er = NAN, tand = NAN;
    std::string          line = "none";
    double               solidPct = NAN, cpwGap = NAN;
};


/// The dielectric between two copper layers of the stackup: thickness and thickness-weighted loss tangent.
void between( const STACKUP& su, const std::string& a, const std::string& b, double& h, double& tand )
{
    int ia = -1, ib = -1;

    for( size_t k = 0; k < su.layers.size(); k++ )
    {
        if( su.layers[k].copper && su.layers[k].name == a )
            ia = (int) k;

        if( su.layers[k].copper && su.layers[k].name == b )
            ib = (int) k;
    }

    h = 0;
    tand = NAN;

    if( ia < 0 || ib < 0 )
        return;

    double tt = 0;

    for( int k = std::min( ia, ib ) + 1; k < std::max( ia, ib ); k++ )
    {
        if( su.layers[k].copper )
            continue;

        h += su.layers[k].thickness;
        tt += su.layers[k].thickness * su.layers[k].tand;
    }

    if( h > 0 )
        tand = tt / h;
}


STACK_HERE stackHere( const PHYSICS& m, const STACKUP& su, const HIT& hit, double aWidth, PT aDir )
{
    STACK_HERE  s;
    std::string layer = m.copper[hit.li].name;
    s.tr = TraceOn( su, layer );

    if( !s.tr )
        return s;

    s.line = s.tr->stripline ? "stripline" : "microstrip";
    s.er = s.tr->er;
    double tt = 0, hh = 0;

    for( const std::string& name : s.tr->reference )
    {
        REF r;
        r.layer = name;
        r.li = m.LayerIndex( name );
        double tand;
        between( su, layer, name, r.h, tand );

        if( r.li >= 0 )
        {
            if( const PHYS_FILL* f = fillAt( m, r.li, hit.p.x, hit.p.y ) )
                r.net = f->net;
        }

        if( std::isfinite( tand ) )
        {
            tt += tand * r.h;
            hh += r.h;
        }

        s.refs.push_back( r );
    }

    std::stable_sort( s.refs.begin(), s.refs.end(), []( const REF& a, const REF& b ) { return a.h < b.h; } );

    if( hh > 0 )
        s.tand = tt / hh;

    // how solid the nearest reference is: a window along the item and a band of three dielectric heights either
    // side of it (si_check's margin), sampled on the reference layer
    if( !s.refs.empty() && s.refs.front().li >= 0 )
    {
        const REF& r = s.refs.front();
        double     h = std::max( r.h, 0.05 );
        double     along = std::max( 1.0, 5 * h ), across = aWidth / 2 + 3 * h;
        PT         n = { -aDir.y, aDir.x };
        std::string net = r.net;
        int         covered = 0, total = 0;

        if( net.empty() )
        {
            // nothing under the point itself: the net that covers most of the window
            std::map<std::string, int> count;

            for( int i = -5; i <= 5; i++ )
                for( int j = -3; j <= 3; j++ )
                {
                    double x = hit.p.x + aDir.x * along * i / 5 + n.x * across * j / 3;
                    double y = hit.p.y + aDir.y * along * i / 5 + n.y * across * j / 3;

                    if( const PHYS_FILL* f = fillAt( m, r.li, x, y ) )
                        count[f->net]++;
                }

            int most = 0;

            for( const auto& [k, c] : count )
                if( c > most )
                {
                    most = c;
                    net = k;
                }
        }

        for( int i = -5; i <= 5; i++ )
        {
            for( int j = -3; j <= 3; j++ )
            {
                double x = hit.p.x + aDir.x * along * i / 5 + n.x * across * j / 3;
                double y = hit.p.y + aDir.y * along * i / 5 + n.y * across * j / 3;
                total++;

                if( !net.empty() && fillAt( m, r.li, x, y, &net ) )
                    covered++;
            }
        }

        s.solidPct = total ? 100.0 * covered / total : NAN;
    }

    // a track with ground poured beside it on its own layer, both sides, within three heights: coplanar
    if( ( hit.type == "track" || hit.type == "arc" ) && !s.tr->stripline && aWidth > 0 )
    {
        PT     n = { -aDir.y, aDir.x };
        double h = std::max( s.tr->h, 0.05 );
        double side[2] = { NAN, NAN };

        for( int k = 0; k < 2; k++ )
        {
            double sign = k ? -1 : 1;

            for( int i = 1; i <= 30; i++ )
            {
                double g = 3 * h * i / 30;
                double x = hit.p.x + sign * n.x * ( aWidth / 2 + g ), y = hit.p.y + sign * n.y * ( aWidth / 2 + g );
                const PHYS_FILL* f = fillAt( m, hit.li, x, y );

                if( f )
                {
                    if( IsGround( f->net ) )
                        side[k] = g;

                    break;
                }
            }
        }

        if( std::isfinite( side[0] ) && std::isfinite( side[1] ) )
        {
            s.line = "cpwg";
            s.cpwGap = std::min( side[0], side[1] );
        }
    }

    return s;
}


// ---------------------------------------------------------------- DC values at a point of the net

struct DC_AT
{
    double dropMv = NAN, amps = NAN, j = NAN;
};


DC_AT dcAt( const PHYSICS& m, const IR_RESULT& r, int li, double x, double y, double aWidth )
{
    DC_AT              out;
    const IR_SEGMENT*  best = nullptr;
    double             bestD = INFINITY, bestU = 0;

    for( const IR_SEGMENT& sg : r.segments )
    {
        if( sg.li != li )
            continue;

        double u, d = segDist( x, y, sg.x1, sg.y1, sg.x2, sg.y2, u );

        if( d <= sg.w / 2 + 1e-3 && d < bestD )
        {
            best = &sg;
            bestD = d;
            bestU = u;
        }
    }

    const std::string& layer = m.copper[li].name;

    if( best )
    {
        // a narrow track, solved as a resistor of its own: the drop is linear along it
        out.dropMv = best->mv1 + ( best->mv2 - best->mv1 ) * bestU;
        out.j = best->j;
        out.amps = best->j * best->w * cuThick( m, li );
        return out;
    }

    out.dropMv = MapAt( r.drop, layer, x, y );
    out.j = MapAt( r.density, layer, x, y );

    if( aWidth > 0 && std::isfinite( out.j ) )
        out.amps = out.j * aWidth * cuThick( m, li );

    return out;
}


// ---------------------------------------------------------------- the path along the net

struct SAMPLE
{
    double s = 0, x = 0, y = 0, w = 0, z0 = NAN;
    int    li = 0;
    bool   track = false;
};


/// The PHYS_TRACK a topology edge is a piece of (for its arc), nullptr when none matches.
const PHYS_TRACK* trackOfEdge( const PHYSICS& m, const TOPOLOGY& t, const TEDGE& e )
{
    const TNODE& a = t.nodes[e.a];
    const TNODE& b = t.nodes[e.b];
    int          li = m.LayerIndex( e.layer );

    for( const PHYS_TRACK& tr : m.tracks )
    {
        if( tr.li != li || ( std::isfinite( e.w ) && std::abs( tr.w - e.w ) > 1e-6 ) )
            continue;

        if( std::find( t.nets.begin(), t.nets.end(), tr.net ) == t.nets.end() )
            continue;

        double u, d;
        PT     q;
        tr.Nearest( a.x, a.y, u, q, d );

        if( d > tr.w / 2 + 0.01 )
            continue;

        tr.Nearest( b.x, b.y, u, q, d );

        if( d <= tr.w / 2 + 0.01 )
            return &tr;
    }

    return nullptr;
}


struct LEG
{
    int    edge = -1;
    bool   fwd = true;
    double u0 = 0, u1 = 1;   ///< the part of the edge, as fractions from its node a
};


/// Sample legs of the topology every aStep mm; aProbeLeg/aProbeU mark where the probe is (s returned in aProbeS).
std::vector<SAMPLE> sampleLegs( const PHYSICS& m, const TOPOLOGY& t, const std::vector<LEG>& legs, double aStep,
                                int aProbeLeg, double& aProbeS )
{
    std::vector<SAMPLE> out;
    double              s = 0;
    aProbeS = NAN;

    auto at = [&]( const TEDGE& e, const PHYS_TRACK* tr, double u ) -> PT
    {
        const TNODE& a = t.nodes[e.a];
        const TNODE& b = t.nodes[e.b];

        if( tr && tr->arc )
        {
            double ua, ub, d;
            PT     q;
            tr->Nearest( a.x, a.y, ua, q, d );
            tr->Nearest( b.x, b.y, ub, q, d );
            return tr->At( ua + ( ub - ua ) * u );
        }

        return { a.x + ( b.x - a.x ) * u, a.y + ( b.y - a.y ) * u };
    };

    auto push = [&]( PT p, int li, double w, double z0, bool track )
    {
        if( !out.empty() )
            s += std::hypot( p.x - out.back().x, p.y - out.back().y );

        SAMPLE q;
        q.s = s;
        q.x = p.x;
        q.y = p.y;
        q.li = li;
        q.w = w;
        q.z0 = z0;
        q.track = track;
        out.push_back( q );
    };

    for( size_t k = 0; k < legs.size(); k++ )
    {
        const LEG&   lg = legs[k];
        const TEDGE& e = t.edges[lg.edge];
        double       ua = lg.fwd ? lg.u0 : lg.u1, ub = lg.fwd ? lg.u1 : lg.u0;

        if( e.what == "track" )
        {
            const PHYS_TRACK* tr = trackOfEdge( m, t, e );
            int               li = std::max( 0, m.LayerIndex( e.layer ) );
            double            len = std::abs( ub - ua ) * e.len;
            int               n = std::max( 1, (int) std::ceil( len / aStep ) );

            for( int i = out.empty() ? 0 : 1; i <= n; i++ )
                push( at( e, tr, ua + ( ub - ua ) * i / n ), li, e.w, e.z0, true );
        }
        else
        {
            // a via barrel or a part in series: on to the node it leads to
            const TNODE& to = t.nodes[lg.fwd ? e.b : e.a];
            int          li = to.layers.empty() ? 0 : std::max( 0, m.LayerIndex( to.layers.front() ) );

            if( out.empty() )
            {
                const TNODE& from = t.nodes[lg.fwd ? e.a : e.b];
                int lf = from.layers.empty() ? 0 : std::max( 0, m.LayerIndex( from.layers.front() ) );
                push( { from.x, from.y }, lf, 0, NAN, false );
            }

            push( { to.x, to.y }, li, 0, NAN, false );
        }

        if( (int) k == aProbeLeg && !out.empty() )
            aProbeS = out.back().s;
    }

    return out;
}


bool usesEdge( const std::vector<PATH_STEP>& p, int e )
{
    for( const PATH_STEP& s : p )
        if( s.edge == e )
            return true;

    return false;
}


double pathLen( const TOPOLOGY& t, const std::vector<PATH_STEP>& p )
{
    return PathDelay( t, p ).len;
}


std::string fromOf( const DI_PART* p, bool& estimated, std::string& note )
{
    estimated = true;

    if( !p )
        return "typical";

    note = p->why;

    if( p->from == "field" )
    {
        estimated = false;
        return "given";
    }

    if( p->from == "datasheet" )
        return p->page > 0 ? "datasheet p." + std::to_string( p->page ) : "datasheet";

    if( p->from == "estimate" )
        return "typical";

    return "computed";
}


std::string netClass( const std::string& net )
{
    if( IsGround( net ) )
        return "ground";

    if( IsSupply( net ) )
        return "supply";

    if( IsPairNet( net ) )
        return "pair";

    if( NetKind( net ) == "rf" )
        return "rf";

    static const std::regex clk( R"((^|[_/\-.])(CLK|SCLK|SCK|MCLK|BCLK|LRCLK|REFCLK|CK|XTAL|OSC)\w*$)",
                                 std::regex::icase );

    if( std::regex_search( Bare( net ), clk ) )
        return "clock";

    return "signal";
}


// ---------------------------------------------------------------- the net's possible states (shared NET_STATES)

bool rxi( const std::string& s, const char* re )
{
    return std::regex_search( s, std::regex( re, std::regex::icase ) );
}


/// The part's class in SIM_MODEL_ESTIMATE::Classify words, from what a board knows (reference and value).
std::string boardPartKind( const PHYS_FP& f )
{
    const std::string& v = f.value;

    if( rxi( f.ref, "^(R|RN)\\d" ) ) return "resistor";
    if( rxi( f.ref, "^C\\d" ) ) return "capacitor";
    if( rxi( f.ref, "^(L|FB)\\d" ) ) return "inductor";
    if( rxi( f.ref, "^(J|P|CN|USB|TP)\\d" ) ) return "connector";
    if( rxi( f.ref, "^(LED|D)\\d" ) ) return rxi( v, "LED" ) || rxi( f.ref, "^LED" ) ? "led" : "diode";
    if( rxi( f.ref, "^Q\\d" ) ) return "transistor";
    if( rxi( v, "STM32|ESP32|ESP8266|RP2040|RP2350|ATMEGA|ATTINY|ATSAM|SAMD|NRF5|CH5\\d|CH32|GD32|PIC\\d|MSP430|EFR32|LPC\\d|IMXRT|MIMXRT|XC7|ICE40|ECP5" ) )
        return "mcu";
    if( rxi( v, "LM358|OPA\\d|TL07|MCP60|LMV3|TLV9|AD86|OP\\d{2}" ) ) return "opamp";
    if( rxi( v, "AMS1117|LDO|TLV7|MCP17|AP2112|XC62|LP59|TPS7" ) ) return "ldo";
    if( rxi( v, "TPS5|TPS6|LMR|MP\\d{4}|BUCK" ) ) return "buck";
    if( rxi( f.ref, "^U\\d" ) ) return "ic";
    return "";
}


/// The net described for NET_STATES from the board: its pads (pin types, names), the parts' supplies, and the
/// resistors and capacitors on it.  Datasheet I/O facts come from the request's facts[ref].io when given.
NET_STATE_INPUT boardNetStates( const PHYSICS& m, const std::string& aNet, const json& aFacts )
{
    NET_STATE_INPUT in;
    in.net = aNet;

    if( IsGround( aNet ) )
        in.rail = { 0, "ground" };
    else if( IsSupply( aNet ) && VoltsOf( aNet ) > 0 )
        in.rail = { VoltsOf( aNet ), "its name" };

    auto rowFact = []( const json& r, const char* prefer ) -> NET_STATE_FACT
    {
        if( r.is_number() )
            return { r.get<double>(), "datasheet" };

        if( !r.is_object() )
            return {};

        auto get = [&]( const char* k ) { return r.contains( k ) && r[k].is_number() ? r[k].get<double>() : NAN; };
        double v = get( prefer );

        for( const char* k : { "typ", "min", "max", "value" } )
            if( !std::isfinite( v ) )
                v = get( k );

        int page = r.contains( "page" ) && r["page"].is_number() ? r["page"].get<int>() : 0;
        return { v, page > 0 ? "datasheet p." + std::to_string( page ) : std::string( "datasheet" ) };
    };

    for( const PHYS_PAD& pad : m.pads )
    {
        if( pad.net != aNet || pad.fp < 0 || pad.fp >= (int) m.footprints.size() )
            continue;

        const PHYS_FP& f = m.footprints[pad.fp];

        if( f.dnp )
            continue;

        const std::string kind = boardPartKind( f );

        if( ( kind == "resistor" || kind == "capacitor" ) && f.pads.size() == 2 )
        {
            const PHYS_PAD& other = m.pads[f.pads[0] == (int) ( &pad - &m.pads[0] ) ? f.pads[1] : f.pads[0]];
            std::optional<double> v = PartValue( f.value, kind == "resistor" ? 'R' : 'C' );

            if( kind == "resistor" )
            {
                NET_STATE_RESISTOR r;
                r.ref = f.ref;
                r.pin = pad.number;
                r.ohms = v ? *v : NAN;
                r.source = "value";
                r.otherNet = other.net;
                r.otherPin = other.number;

                if( IsGround( other.net ) )
                    r.otherV = { 0, "ground" };
                else if( IsSupply( other.net ) && VoltsOf( other.net ) > 0 )
                    r.otherV = { VoltsOf( other.net ), "rail " + other.net };

                in.resistors.push_back( r );
            }
            else
            {
                in.caps.push_back( { f.ref, pad.number, v ? *v : NAN, other.net } );
            }

            if( !other.net.empty() && !in.rails.count( other.net ) )
            {
                if( IsGround( other.net ) )
                    in.rails[other.net] = { 0, "ground" };
                else if( IsSupply( other.net ) && VoltsOf( other.net ) > 0 )
                    in.rails[other.net] = { VoltsOf( other.net ), "its name" };
            }

            continue;
        }

        NET_STATE_PIN s;
        s.ref = f.ref;
        s.number = pad.number;
        s.name = pad.pinFunction;
        s.type = pad.pinType.empty() ? "unspecified" : pad.pinType;
        s.kind = kind;

        // the part's I/O supply: its power pins, an IO supply first, then VDD/VCC.  The best kind of pin decides:
        // when its rail's voltage is not known the level is not known (a VBAT pin does not stand in for VDDIO).
        int rank = -1;

        for( int pi : f.pads )
        {
            const PHYS_PAD& q = m.pads[pi];

            if( q.net.empty() || IsGround( q.net ) )
                continue;

            if( q.pinType != "power_in" && !rxi( q.pinFunction, "^(VDD|VCC|DVDD|IOVDD|VDDIO|V\\+|VS)" ) )
                continue;

            int    r = rxi( q.pinFunction, "IO" ) ? 2 : rxi( q.pinFunction, "^(VDD|VCC|DVDD|V\\+|VS)" ) ? 1 : 0;
            double v = IsSupply( q.net ) ? VoltsOf( q.net ) : NAN;
            bool   known = std::isfinite( v ) && v > 0;

            if( r > rank )
            {
                s.supply = known ? NET_STATE_FACT{ v, "rail " + q.net } : NET_STATE_FACT{};
                rank = r;
            }
            else if( r == rank && known && ( !s.supply.has() || v > s.supply.value ) )
            {
                s.supply = { v, "rail " + q.net };
            }
        }

        const std::string& nm = pad.pinFunction;

        if( kind == "mcu" && s.type != "power_in" && s.type != "power_out"
            && ( s.type == "bidirectional" || s.type == "tri_state"
                 || rxi( nm, "^(P[A-Z]\\d+|P\\d+[._]\\d+|GPIO\\d+|IO\\d+|R[A-G]\\d+)" ) ) )
        {
            s.gpio = true;
        }

        if( rxi( nm, "(^|[/_ ])(ADC\\d*|AIN\\d*|AN\\d+|A\\d+|VREF[+-]?|DAC\\d*|AOUT|ANALOG)($|[/_ ])" )
            || rxi( nm, "ADC\\d*_IN|_ADC|ADC_" ) || kind == "opamp" )
        {
            s.analog = true;
        }

        if( s.type == "open_collector" || rxi( nm, "(^|[/_ ])(OD|OC)($|[/_ ])" ) )
            s.openDrain = true;

        if( aFacts.is_object() && aFacts.contains( f.ref ) && aFacts[f.ref].is_object()
            && aFacts[f.ref].contains( "io" ) && aFacts[f.ref]["io"].is_object() )
        {
            const json& io = aFacts[f.ref]["io"];
            const std::pair<const char*, const char*> keys[] = {
                { "voh", "min" }, { "vol", "max" }, { "vih", "min" }, { "vil", "max" }, { "pull_up", "typ" },
                { "pull_down", "typ" }, { "drive", "max" }, { "analog_min", "min" }, { "analog_max", "max" }
            };

            for( const auto& [k, prefer] : keys )
            {
                if( !io.contains( k ) )
                    continue;

                NET_STATE_FACT fct = rowFact( io[k], prefer );

                if( !fct.has() )
                    continue;

                std::string key = k;
                NET_STATE_FACT* to = key == "voh" ? &s.voh : key == "vol" ? &s.vol : key == "vih" ? &s.vih
                                     : key == "vil" ? &s.vil : key == "pull_up" ? &s.pullUp
                                     : key == "pull_down" ? &s.pullDown : key == "drive" ? &s.drive
                                     : key == "analog_min" ? &s.analogMin : &s.analogMax;
                *to = fct;
            }
        }

        NET_STATES::FillTypical( s );
        in.pins.push_back( s );
    }

    return in;
}


} // namespace


double MapAt( const std::vector<LAYER_MAP>& aMaps, const std::string& aLayer, double x, double y )
{
    for( const LAYER_MAP& mp : aMaps )
    {
        if( mp.layer != aLayer || mp.nx <= 0 || mp.ny <= 0 || mp.h <= 0 )
            continue;

        int i = (int) std::floor( ( x - mp.x0 ) / mp.h ), j = (int) std::floor( ( y - mp.y0 ) / mp.h );

        auto val = [&]( int a, int b ) -> double
        {
            if( a < 0 || b < 0 || a >= mp.nx || b >= mp.ny )
                return NAN;

            size_t k = (size_t) b * mp.nx + a;
            return k < mp.v.size() ? (double) mp.v[k] : NAN;
        };

        double v = val( i, j );

        if( std::isfinite( v ) )
            return v;

        // the point is on copper the cell grid just misses (an edge): the nearest filled neighbour
        double best = NAN, bestD = INFINITY;

        for( int b = j - 1; b <= j + 1; b++ )
            for( int a = i - 1; a <= i + 1; a++ )
            {
                double w = val( a, b );
                double d = std::hypot( mp.x0 + ( a + 0.5 ) * mp.h - x, mp.y0 + ( b + 0.5 ) * mp.h - y );

                if( std::isfinite( w ) && d < bestD )
                {
                    best = w;
                    bestD = d;
                }
            }

        return best;
    }

    return NAN;
}


json PointProbe( const PHYSICS& m, const json& rq, const THERMAL_OPTIONS_READER& aThermalOptions )
{
    if( !rq.contains( "x" ) || !rq.contains( "y" ) || !rq["x"].is_number() || !rq["y"].is_number() )
        return { { "error", "Give the point: x and y in mm (board coordinates, Y down)." } };

    if( m.copper.empty() )
        return { { "error", "The board has no copper layers." } };

    const double x = rq["x"].get<double>(), y = rq["y"].get<double>();
    const double ambient = numOr( rq, "ambient_c", 25 );
    const bool   autoIn = rq.value( "auto", true ) != false;
    const bool   wantProfile = rq.value( "profile", true ) != false;

    std::vector<std::string> notes, assumed;
    VALUES                   values;

    // ---- which analyses
    // "analyses" given (even empty): only those; else every one that applies to the point
    std::set<std::string> asked;
    const bool            explicitAnalyses = rq.contains( "analyses" ) && ( rq["analyses"].is_array() || rq["analyses"].is_string() );

    for( const std::string& a : strings( rq, "analyses" ) )
        asked.insert( a );

    // ---- the layer
    int layerAsked = -1;

    if( rq.contains( "layer" ) && rq["layer"].is_string() && !rq["layer"].get<std::string>().empty() )
    {
        layerAsked = m.LayerIndex( rq["layer"].get<std::string>() );

        if( layerAsked < 0 )
            return { { "error", "There is no copper layer " + rq["layer"].get<std::string>() + " on the board." } };
    }

    // ---- the item
    std::optional<HIT> found;

    if( rq.contains( "item" ) && rq["item"].is_string() && !rq["item"].get<std::string>().empty() )
        found = hitOfItem( m, rq["item"].get<std::string>(), layerAsked, x, y, notes );

    if( !found )
    {
        if( layerAsked >= 0 )
            found = hitOn( m, layerAsked, x, y );
        else
            for( int li = 0; li < (int) m.copper.size() && !found; li++ )
                found = hitOn( m, li, x, y );
    }

    HIT hit;

    if( found )
        hit = *found;
    else
    {
        hit.type = "board";
        hit.li = layerAsked >= 0 ? layerAsked : 0;
        hit.p = { x, y };
    }

    if( !m.outline.empty() && !InRings( m.outline, x, y ) )
        notes.push_back( "The point is outside the board's outline." );

    if( hit.uuid.empty() )
    {
        if( hit.type == "track" || hit.type == "arc" )
            hit.uuid = trackUuid( m, hit.idx );
        else if( hit.type == "via" )
            hit.uuid = m.vias[hit.idx].id;
        else if( hit.type == "pad" && m.pads[hit.idx].pad )
            hit.uuid = m.pads[hit.idx].pad->m_Uuid.AsStdString();
        else if( hit.type == "zone" )
            hit.uuid = zoneUuid( m, hit );
    }

    std::string net = hit.net;

    if( rq.contains( "net" ) && rq["net"].is_string() && !rq["net"].get<std::string>().empty() )
        net = rq["net"].get<std::string>();

    const std::string layer = m.copper[hit.li].name;
    const bool        isTrack = hit.type == "track" || hit.type == "arc";
    const PHYS_TRACK* trk = isTrack ? &m.tracks[hit.idx] : nullptr;
    double            width = trk ? trk->w : 0;
    PT                dir = { 1, 0 };

    if( trk )
    {
        PT a = trk->At( std::max( 0.0, hit.u - 1e-3 ) ), b = trk->At( std::min( 1.0, hit.u + 1e-3 ) );
        double l = std::hypot( b.x - a.x, b.y - a.y );

        if( l > 1e-12 )
            dir = { ( b.x - a.x ) / l, ( b.y - a.y ) / l };
    }

    json out = { { "ok", true } };
    out["at"] = { { "x", R3( hit.p.x ) }, { "y", R3( hit.p.y ) }, { "layer", layer } };

    // ---- where
    json item = { { "type", hit.type } };

    if( !hit.uuid.empty() )
        item["uuid"] = hit.uuid;

    if( !net.empty() || hit.type != "board" )
        item["net"] = net;

    values.Add( "where", "item", hit.type, "", "computed", false );

    if( !net.empty() )
        values.Add( "where", "net", Bare( net ), "", "computed", false );

    values.Add( "where", "layer", layer, "", "computed", false );
    values.Add( "where", "position", Num( R3( hit.p.x ) ) + ", " + Num( R3( hit.p.y ) ), "mm", "computed", false );

    if( trk )
    {
        item["width_mm"] = R3( trk->w );
        item["length_mm"] = R3( trk->Length() );
        values.Add( "where", "width", R3( trk->w ), "mm", "computed", false );
        values.Add( "where", "length", R3( trk->Length() ), "mm", "computed", false );
    }
    else if( hit.type == "via" )
    {
        const PHYS_VIA& v = m.vias[hit.idx];
        width = v.size;
        item["width_mm"] = R3( v.size );
        item["drill_mm"] = R3( v.drill );
        values.Add( "where", "size", R3( v.size ), "mm", "computed", false );
        values.Add( "where", "drill", R3( v.drill ), "mm", "computed", false );
    }
    else if( hit.type == "pad" )
    {
        const PHYS_PAD& p = m.pads[hit.idx];

        if( p.fp >= 0 )
            item["ref"] = m.footprints[p.fp].ref;

        item["pad"] = p.number;
        item["width_mm"] = R3( std::min( p.w, p.h ) );

        if( p.thruHole )
            item["drill_mm"] = R3( p.drill );

        values.Add( "where", "pad", p.Name( m ), "", "computed", false );
    }

    out["item"] = item;

    // ---- the net
    const std::string cls = net.empty() ? std::string() : netClass( net );
    const bool        supply = !net.empty() && IsSupply( net );
    const bool        ground = !net.empty() && IsGround( net );

    if( !net.empty() )
    {
        json nj = { { "name", net }, { "class", cls } };
        double v = VoltsOf( net );

        if( v >= 0 )
            nj["volts"] = v;
        else if( ground )
            nj["volts"] = 0;

        if( cls == "pair" )
        {
            std::string partner = PartnerNet( m, net );

            if( !partner.empty() )
                nj["pair"] = partner;

            std::string iface = PairInterface( net );

            if( !iface.empty() )
                nj["interface"] = iface;
        }

        out["net"] = nj;
        values.Add( "where", "class", cls, "", "computed", false );
    }

    // ---- the stackup here
    STACKUP    su = StackupOf( m );
    STACK_HERE sh = stackHere( m, su, hit, width, dir );
    const bool stackAssumed = m.stack.assumed || su.assumed;
    const std::string stackFrom = stackAssumed ? "assumed" : "stackup";
    {
        const CU_LAYER* cu = m.stack.Cu( layer );
        json            sj = { { "layer", layer }, { "line", sh.line }, { "assumed", stackAssumed }, { "text", m.stack.text } };
        json            refs = json::array();

        if( cu )
        {
            sj["copper_um"] = R2( cu->t * 1000 );
            sj["z_mm"] = R3( cu->z );
            values.Add( "stackup", "copper", R2( cu->t * 1000 ), "um", stackFrom, stackAssumed );
            values.Add( "stackup", "depth", R3( cu->z ), "mm", stackFrom, stackAssumed, "from the top of the board" );
        }

        for( const REF& r : sh.refs )
        {
            json rj = { { "layer", r.layer }, { "net", r.net }, { "h_mm", R3( r.h ) } };
            refs.push_back( rj );
            values.Add( "stackup", "reference " + r.layer, R3( r.h ), "mm", stackFrom, stackAssumed,
                        r.net.empty() ? "no pour under the point on this layer" : "poured " + Bare( r.net ) );
        }

        sj["ref"] = refs;

        if( std::isfinite( sh.er ) )
        {
            sj["er"] = R2( sh.er );
            values.Add( "stackup", "Er", R2( sh.er ), "", stackFrom, stackAssumed );
        }

        if( std::isfinite( sh.tand ) )
        {
            sj["tand"] = R3( sh.tand * 1000 ) / 1000;
            values.Add( "stackup", "loss tangent", sj["tand"], "", stackFrom, stackAssumed );
        }

        if( std::isfinite( sh.solidPct ) )
        {
            sj["solid_pct"] = R2( sh.solidPct );
            values.Add( "stackup", "solid reference", std::round( sh.solidPct ), "%", "computed", false,
                        "the nearest reference in a window round the point" );
        }

        if( std::isfinite( sh.cpwGap ) )
            sj["cpw_gap_mm"] = R3( sh.cpwGap );

        values.Add( "stackup", "line", sh.line, "", stackFrom, stackAssumed );

        if( stackAssumed )
            assumed.push_back( "the stackup (none is set: " + m.stack.text + ")" );

        out["stackup"] = sj;
    }

    // ---- thermal (before DC: the copper's temperature sets its resistance)
    const bool wantThermal = explicitAnalyses ? asked.count( "thermal" ) > 0 : supply;
    std::optional<THERMAL_RESULT> th;
    bool                          powersEstimated = false;

    // the DC inputs, also the thermal solve's rail for the probed net
    const bool  givenCurrent = rq.contains( "current" ) && rq["current"].is_number() && rq["current"].get<double>() > 0;
    const bool  givenLoads = rq.contains( "loads" ) && rq["loads"].is_object() && !rq["loads"].empty();
    const bool  wantDc = !net.empty() && ( explicitAnalyses ? asked.count( "dc" ) > 0
                                                          : ( ( supply && !ground ) || givenCurrent || givenLoads ) );
    IR_OPTIONS  io;
    bool        loadsEstimated = false, voltsEstimated = false;
    std::string voltsFrom = "assumed", voltsNote;

    std::optional<DESIGN_INPUTS> di;

    if( wantDc )
    {
        io.net = net;
        io.tempC = ambient;
        io.riseC = RISE_K;
        io.source = strings( rq, "source" );
        io.volts = numOr( rq, "volts", -1 );
        io.current = givenCurrent ? rq["current"].get<double>() : -1;

        if( givenLoads )
            for( auto e = rq["loads"].begin(); e != rq["loads"].end(); ++e )
                if( e->is_number() )
                    io.loads.emplace_back( e.key(), e->get<double>() );

        if( io.volts > 0 )
            voltsFrom = "given";

        if( autoIn && ( io.source.empty() || io.volts <= 0 || ( !givenCurrent && !givenLoads ) ) )
        {
            try
            {
                di = DesignInputs( m, rq.value( "facts", json::object() ) );
            }
            catch( const ANALYSIS_ERROR& e )
            {
                notes.push_back( std::string( "The design's inputs could not be read: " ) + e.what() );
            }
        }

        const DI_RAIL* rail = nullptr;

        if( di )
            for( const DI_RAIL& r : di->rails )
                if( r.net == net || Bare( r.net ) == Bare( net ) )
                    rail = &r;

        if( rail )
        {
            if( io.source.empty() && !rail->source.empty() )
            {
                io.source = rail->source;
                values.Add( "dc", "source", rail->source.front(), "", "computed", false,
                            rail->sourceRef.empty() ? "" : "the " + rail->sourceKind + " " + rail->sourceRef );
            }

            if( io.volts <= 0 && rail->volts > 0 && rail->voltsFrom != "its name" )
            {
                io.volts = rail->volts;
                voltsFrom = rail->voltsFrom == "divider" ? "computed"
                            : rail->voltsFrom == "datasheet" ? "datasheet" : "assumed";
                voltsEstimated = voltsFrom != "computed";
                voltsNote = "the rail's " + rail->voltsFrom;
            }

            if( !givenCurrent && !givenLoads )
            {
                for( const auto& [ref, a] : rail->loads )
                {
                    if( !( a > 0 ) )
                        continue;

                    // only the parts with a pad on the net draw from it here
                    bool on = false;

                    for( const PHYS_PAD& p : m.pads )
                        if( p.fp >= 0 && p.net == net && m.footprints[p.fp].ref == ref )
                            on = true;

                    if( !on )
                        continue;

                    const DI_PART* part = nullptr;

                    for( const DI_PART& p : di->parts )
                        if( p.ref == ref )
                            part = &p;

                    bool        est;
                    std::string note;
                    std::string from = fromOf( part, est, note );
                    io.loads.emplace_back( ref, a );
                    loadsEstimated = loadsEstimated || est;
                    values.Add( "dc", "load " + ref, R3( a ), "A", from, est, note );
                }
            }
        }

        if( io.volts <= 0 )
        {
            double v = VoltsOf( net );

            if( v >= 0 )
            {
                voltsFrom = "assumed";
                voltsEstimated = true;
                voltsNote = "the nominal voltage the net's name says";
            }
            else
            {
                voltsFrom = "assumed";
                voltsEstimated = true;
                voltsNote = "the rail's voltage is not known (no regulator output, divider or name gives it): the "
                            "solve uses 3.3 V, so read the drop and current, not the voltage";
                assumed.push_back( net + " has no known voltage; 3.3 V is assumed for its DC solve." );
            }
        }
    }

    if( wantThermal )
    {
        json tq = rq;
        tq["kind"] = "thermal";
        tq["ambient_c"] = ambient;

        for( const char* k : { "x", "y", "layer", "item", "net", "current", "analyses", "profile", "loads", "source",
                               "volts" } )
            tq.erase( k );

        if( autoIn )
        {
            try
            {
                FillAnalysisInputs( m, tq );
            }
            catch( const ANALYSIS_ERROR& e )
            {
                notes.push_back( std::string( "The design's powers could not be read: " ) + e.what() );
            }
        }

        powersEstimated = aThermalOptions && tq.contains( "auto_filled" ) && tq["auto_filled"].contains( "powers" );

        // the probed rail heats its copper too, with the same inputs as its DC solve
        if( wantDc && ( !tq.contains( "rails" ) || !tq["rails"].is_object() || !tq["rails"].contains( net ) ) )
        {
            json rail = json::object();

            if( !io.loads.empty() )
            {
                json l = json::object();

                for( const auto& [k, a] : io.loads )
                    l[k] = a;

                rail["loads"] = l;
            }
            else if( io.current > 0 )
                rail["current"] = io.current;

            if( !io.source.empty() )
                rail["source"] = io.source;

            if( io.volts > 0 )
                rail["volts"] = io.volts;

            if( rail.contains( "loads" ) || rail.contains( "current" ) )
            {
                if( !tq.contains( "rails" ) || !tq["rails"].is_object() )
                    tq["rails"] = json::object();

                tq["rails"][net] = rail;
            }
        }

        try
        {
            THERMAL_OPTIONS to;

            if( aThermalOptions )
            {
                to = aThermalOptions( tq );
            }
            else if( wantDc )
            {
                // no reader for the request's own options: the probed rail's Joule heat alone
                THERMAL_RAIL tr;
                tr.net = net;
                tr.current = io.loads.empty() ? io.current : -1;
                tr.loads = io.loads;
                tr.source = io.source;
                tr.volts = io.volts;

                if( tr.current > 0 || !tr.loads.empty() )
                    to.rails.push_back( tr );
            }

            to.ambientC = ambient;
            th = ThermalMap( m, to );

            for( const std::string& a : th->assumed )
                assumed.push_back( "thermal: " + a );
        }
        catch( const ANALYSIS_ERROR& e )
        {
            notes.push_back( std::string( "The thermal map could not be solved: " ) + e.what() );
        }
    }

    auto tempAt = [&]( int li, double px, double py ) -> double
    {
        if( !th || li < 0 || li >= (int) m.copper.size() )
            return NAN;

        return MapAt( th->maps, m.copper[li].name, px, py );
    };

    const double tHere = tempAt( hit.li, hit.p.x, hit.p.y );

    if( th )
    {
        json tj = { { "ambient_c", ambient } };
        bool est = powersEstimated;

        if( std::isfinite( tHere ) )
        {
            tj["temp_c"] = R2( tHere );
            tj["rise_c"] = R2( tHere - ambient );
            values.Add( "thermal", "temperature", R2( tHere ), "C", est ? "typical" : "computed", est,
                        est ? "the parts' powers come from their datasheets or typical figures" : "" );
            values.Add( "thermal", "rise", R2( tHere - ambient ), "K", est ? "typical" : "computed", est );
        }

        values.Add( "thermal", "ambient", ambient, "C", rq.contains( "ambient_c" ) ? "given" : "assumed",
                    !rq.contains( "ambient_c" ) );

        const THERMAL_PART* near = nullptr;
        double              nd = INFINITY;

        for( const THERMAL_PART& p : th->parts )
        {
            double d = std::hypot( p.at.x - hit.p.x, p.at.y - hit.p.y );

            if( p.watts > 0 && d < nd )
            {
                near = &p;
                nd = d;
            }
        }

        if( near )
        {
            tj["nearest_part"] = { { "ref", near->ref }, { "temp_c", R2( near->tempC ) }, { "dist_mm", R2( nd ) } };
            values.Add( "thermal", "nearest part " + near->ref, R2( near->tempC ), "C", est ? "typical" : "computed",
                        est, Num( R2( nd ) ) + " mm away" );
        }

        out["thermal"] = tj;
    }

    // ---- the line
    const double tCopper = std::isfinite( tHere ) ? tHere : ambient;
    double       z0 = NAN;

    if( trk && sh.tr )
    {
        z0 = Z0( *sh.tr, trk->w );
        double ee = eeffOf( *sh.tr, trk->w );
        double t = cuThick( m, hit.li );
        double rMohmMm = RhoCu( tCopper ) * 1e6 / ( trk->w * t );   // rho [ohm m] 1e-3 m / (w t 1e-6 m2), in mOhm
        double delay = std::sqrt( ee ) / C_M_S * 1e9;               // ps/mm
        double lNh = z0 * std::sqrt( ee ) / C_M_S * 1e6;            // H/m -> nH/mm
        double cPf = std::sqrt( ee ) / ( z0 * C_M_S ) * 1e9;        // F/m -> pF/mm
        json   lj = { { "z0_ohm", R2( z0 ) }, { "er_eff", R3( ee ) }, { "delay_ps_mm", R3( delay ) },
                      { "r_mohm_mm", R3( rMohmMm ) }, { "l_nh_mm", R3( lNh ) }, { "c_pf_mm", R3( cPf ) },
                      { "temp_c", R2( tCopper ) } };

        values.Add( "line", "Z0", R2( z0 ), "ohm", stackFrom, stackAssumed,
                    sh.line == "cpwg" ? "the microstrip figure: the coplanar ground lowers it a little"
                                      : ( sh.tr->stripline ? "IPC-2141 stripline" : "Hammerstad microstrip" ) );

        if( cls == "pair" )
        {
            std::string partner = PartnerNet( m, net );
            double      gap = INFINITY;

            for( const PHYS_TRACK& o : m.tracks )
            {
                if( o.net != partner || o.li != hit.li )
                    continue;

                double u, d;
                PT     q;
                o.Nearest( hit.p.x, hit.p.y, u, q, d );
                gap = std::min( gap, d - ( o.w + trk->w ) / 2 );
            }

            if( std::isfinite( gap ) && gap > 0 && gap < std::max( 1.0, 5 * trk->w ) )
            {
                double zd = Zdiff( *sh.tr, trk->w, gap );
                lj["zdiff_ohm"] = R2( zd );
                lj["gap_mm"] = R3( gap );
                values.Add( "line", "Zdiff", R2( zd ), "ohm", stackFrom, stackAssumed,
                            Num( R3( gap ) ) + " mm from " + Bare( partner ) );
            }
        }

        values.Add( "line", "Er_eff", R3( ee ), "", stackFrom, stackAssumed );
        values.Add( "line", "delay", R3( delay ), "ps/mm", stackFrom, stackAssumed );
        values.Add( "line", "R", R3( rMohmMm ), "mOhm/mm", "computed", false, "at " + Num( R2( tCopper ) ) + " C" );
        values.Add( "line", "L", R3( lNh ), "nH/mm", stackFrom, stackAssumed );
        values.Add( "line", "C", R3( cPf ), "pF/mm", stackFrom, stackAssumed );
        out["line"] = lj;
    }

    // ---- DC
    std::optional<IR_RESULT> ir;

    if( wantDc )
    {
        if( th )
        {
            // the copper as hot as the thermal map says it is
            io.tempAt = [&]( int li, double px, double py )
            {
                double t = tempAt( li, px, py );
                return std::isfinite( t ) ? t : ambient;
            };
        }

        try
        {
            ir = IrDrop( m, io );
        }
        catch( const ANALYSIS_ERROR& e )
        {
            notes.push_back( std::string( "The DC drop could not be solved: " ) + e.what() );
        }
    }

    if( ir )
    {
        const IR_RESULT& r = *ir;
        bool             est = loadsEstimated || voltsEstimated;

        for( const std::string& a : r.assumed )
        {
            assumed.push_back( "dc: " + a );

            // the solver's own guesses (the total current, the voltage) make everything after them an estimate
            if( a.find( " A in all" ) != std::string::npos || a.find( " V (" ) != std::string::npos )
                est = true;
        }

        for( const std::string& n : r.notes )
            notes.push_back( n );

        DC_AT  d = dcAt( m, r, hit.li, hit.p.x, hit.p.y, isTrack ? width : 0 );
        json   dj;
        std::string src;

        for( const std::string& s : r.source )
            src += ( src.empty() ? "" : ", " ) + s;

        dj["source"] = src;
        values.Add( "dc", "rail", R3( r.volts ), "V", voltsFrom, voltsEstimated, voltsNote );
        values.Add( "dc", "rail current", R3( r.current ), "A",
                    givenCurrent || givenLoads ? "given" : ( loadsEstimated ? "typical" : "assumed" ),
                    !( givenCurrent || givenLoads ) );

        // a via carries what its barrel does, a pad what its pin draws or gives
        double amps = d.amps, limit = NAN;

        if( hit.type == "via" )
        {
            const PHYS_VIA& v = m.vias[hit.idx];

            for( const IR_VIA& iv : r.vias )
                if( std::hypot( iv.at.x - v.x, iv.at.y - v.y ) < 0.02 )
                {
                    amps = iv.amps;
                    limit = iv.limitA;
                }

            if( !std::isfinite( d.dropMv ) )
                d.dropMv = MapAt( r.drop, layer, v.x, v.y );
        }
        else if( hit.type == "pad" )
        {
            std::string name = m.pads[hit.idx].Name( m );
            amps = NAN;

            for( const IR_LOAD& l : r.loads )
                if( l.pad == name )
                    amps = l.amps;

            if( r.source.size() == 1 && r.source.front() == name )
                amps = r.current;
        }

        if( isTrack )
            limit = Ipc2221Amps( width * cuThick( m, hit.li ), RISE_K, innerLayer( m, hit.li ) );

        if( std::isfinite( d.dropMv ) )
        {
            double v = r.volts - d.dropMv / 1000;
            dj["volts"] = R3( v * 1000 ) / 1000;
            dj["drop_mv"] = R3( d.dropMv );
            values.Add( "dc", "voltage", R3( v * 1000 ) / 1000, "V", est ? "typical" : "computed", est );
            values.Add( "dc", "drop", R3( d.dropMv ), "mV", est ? "typical" : "computed", est, "from " + src );

            if( r.volts > 0 )
            {
                dj["drop_pct"] = R3( d.dropMv / 10 / r.volts );
                values.Add( "dc", "drop", R3( d.dropMv / 10 / r.volts ), "%", est ? "typical" : "computed", est );
            }
        }
        else
            notes.push_back( "The point is not on copper the DC solve reached." );

        if( std::isfinite( amps ) )
        {
            dj["current_a"] = R3( amps * 1000 ) / 1000;
            values.Add( "dc", "current", R3( amps * 1000 ) / 1000, "A", est ? "typical" : "computed", est,
                        "through this copper" );
        }

        if( std::isfinite( d.j ) )
        {
            dj["density_a_mm2"] = R3( d.j );
            values.Add( "dc", "density", R3( d.j ), "A/mm2", est ? "typical" : "computed", est );

            if( hit.type == "zone" )
            {
                double perMm = d.j * cuThick( m, hit.li );
                double limMm = Ipc2221Amps( cuThick( m, hit.li ), RISE_K, innerLayer( m, hit.li ) );
                dj["current_a_per_mm"] = R3( perMm );
                dj["limit_a_per_mm"] = R3( limMm );
                dj["over"] = perMm > limMm;
                values.Add( "dc", "current per mm of width", R3( perMm ), "A/mm", est ? "typical" : "computed", est );
                values.Add( "dc", "limit per mm of width", R3( limMm ), "A/mm", "computed", false,
                            "IPC-2221 for a 10 K rise (the curve IPC-2152 refines), on a track 1 mm wide" );
            }
        }

        if( std::isfinite( limit ) )
        {
            dj["limit_a"] = R3( limit );
            dj["over"] = std::isfinite( amps ) && amps > limit;
            values.Add( "dc", "limit", R3( limit ), "A", "computed", false,
                        hit.type == "via" ? "IPC-2221 on the barrel's copper, 10 K rise"
                                          : "IPC-2221 for a 10 K rise (the curve IPC-2152 refines)" );

            if( dj["over"].get<bool>() )
            {
                std::string what = hit.type == "via" ? "this via" : hit.type == "zone" ? "this pour" : "this track";
                values.Add( "dc", "over the limit", R3( amps / limit * 100 ), "%", "computed", false,
                            what + " carries " + Num( amps, 3 ) + " A against " + Num( limit, 3 )
                                    + " A for a 10 K rise: widen it, add vias or copper" );
                notes.push_back( "Over the current limit: " + what + " carries " + Num( amps, 3 ) + " A, the limit for a "
                                 "10 K rise is " + Num( limit, 3 ) + " A." );
            }
        }

        if( std::isfinite( tHere ) )
            dj["temp_c"] = R2( tHere );

        out["dc"] = dj;
    }

    // ---- the net's path, for the signal block and the profile
    const bool wantSi = !net.empty() && !supply && ( explicitAnalyses ? asked.count( "si" ) > 0 : true );
    bool       hasTracks = false;

    for( const PHYS_TRACK& t : m.tracks )
        if( t.net == net )
            hasTracks = true;

    std::optional<TOPOLOGY> topo;
    std::optional<ENDS>     ends;

    if( !net.empty() && hasTracks && ( wantSi || ( wantProfile && ir ) ) )
    {
        try
        {
            topo = NetTopology( m, net, wantSi );

            if( wantSi )
            {
                try
                {
                    ends = PickEnds( *topo );
                }
                catch( const ANALYSIS_ERROR& e )
                {
                    notes.push_back( e.what() );
                }
            }
        }
        catch( const ANALYSIS_ERROR& e )
        {
            notes.push_back( std::string( "The net's path could not be followed: " ) + e.what() );
        }
    }

    // where the probe is on the topology: an edge (and how far along it) or a node
    int    probeEdge = -1, probeNode = -1;
    double probeU = 0;

    if( topo )
    {
        if( hit.type == "pad" || hit.type == "via" )
        {
            for( const TNODE& n : topo->nodes )
            {
                if( ( hit.type == "pad" && n.pad == hit.idx ) || ( hit.type == "via" && n.via == hit.idx ) )
                {
                    if( probeNode < 0 || std::find( n.layers.begin(), n.layers.end(), layer ) != n.layers.end() )
                        probeNode = (int) ( &n - topo->nodes.data() );
                }
            }
        }
        else
        {
            double best = INFINITY;

            for( size_t i = 0; i < topo->edges.size(); i++ )
            {
                const TEDGE& e = topo->edges[i];

                if( e.what != "track" || e.layer != layer )
                    continue;

                const TNODE& a = topo->nodes[e.a];
                const TNODE& b = topo->nodes[e.b];
                double       u, d = segDist( hit.p.x, hit.p.y, a.x, a.y, b.x, b.y, u );

                if( d < best )
                {
                    best = d;
                    probeEdge = (int) i;
                    probeU = u;
                }
            }

            // an arc's chord can be off its copper by more than half its width: allow its sagitta
            if( probeEdge >= 0 && best > std::max( width, topo->edges[probeEdge].w ) + 0.5 )
                probeEdge = -1;
        }
    }

    // the path from the start node through the probe to the far end, as legs
    std::vector<LEG>  legs;
    int               probeLeg = -1;
    std::vector<PATH_STEP> toProbe;
    double            partial = 0;   ///< the fraction of the probe's edge from its near node to the probe
    bool              pathFound = false;

    auto nodeOfPad = [&]( const std::string& aName ) -> int
    {
        for( const TNODE& n : topo->nodes )
            if( n.pad >= 0 && m.pads[n.pad].Name( m ) == aName )
                return (int) ( &n - topo->nodes.data() );

        return -1;
    };

    int              startNode = -1;
    std::vector<int> targets;

    if( topo )
    {
        if( ends && wantSi )
        {
            startNode = ends->driver.node;

            for( const TPIN& p : ends->receivers )
                targets.push_back( p.node );
        }
        else if( ir )
        {
            if( !ir->source.empty() )
                startNode = nodeOfPad( ir->source.front() );

            for( const IR_LOAD& l : ir->loads )
            {
                int n = nodeOfPad( l.pad );

                if( n >= 0 )
                    targets.push_back( n );
            }
        }
    }

    if( topo && startNode >= 0 && ( probeEdge >= 0 || probeNode >= 0 ) )
    {
        int nextNode = -1;

        if( probeEdge >= 0 )
        {
            const TEDGE& e = topo->edges[probeEdge];
            auto         pa = PathBetween( *topo, startNode, e.a );
            auto         pb = PathBetween( *topo, startNode, e.b );
            bool         viaA = pa && ( !pb || pathLen( *topo, *pa ) + probeU * e.len <= pathLen( *topo, *pb ) + ( 1 - probeU ) * e.len );

            if( pa || pb )
            {
                toProbe = viaA ? *pa : *pb;

                if( usesEdge( toProbe, probeEdge ) )
                {
                    // the shorter way in runs through the probe's own edge: come in from its other end
                    auto other = viaA ? pb : pa;

                    if( other && !usesEdge( *other, probeEdge ) )
                    {
                        toProbe = *other;
                        viaA = !viaA;
                    }
                }

                for( const PATH_STEP& s : toProbe )
                    legs.push_back( { s.edge, s.fwd, 0, 1 } );

                partial = viaA ? probeU : 1 - probeU;
                legs.push_back( { probeEdge, viaA, viaA ? 0 : probeU, viaA ? probeU : 1 } );
                probeLeg = (int) legs.size() - 1;
                legs.push_back( { probeEdge, viaA, viaA ? probeU : 0, viaA ? 1 : probeU } );
                nextNode = viaA ? e.b : e.a;
                pathFound = true;
            }
        }
        else if( auto p = PathBetween( *topo, startNode, probeNode ) )
        {
            toProbe = *p;

            for( const PATH_STEP& s : toProbe )
                legs.push_back( { s.edge, s.fwd, 0, 1 } );

            probeLeg = legs.empty() ? -1 : (int) legs.size() - 1;
            nextNode = probeNode;
            pathFound = true;
        }

        // on to the far end: the target furthest on that does not come back the way in
        if( pathFound && wantProfile )
        {
            std::optional<std::vector<PATH_STEP>> best;
            double                                bestLen = -1;

            for( int tn : targets )
            {
                if( tn == nextNode )
                    continue;

                auto q = PathBetween( *topo, nextNode, tn );

                if( !q || ( probeEdge >= 0 && usesEdge( *q, probeEdge ) ) )
                    continue;

                bool back = false;

                for( const PATH_STEP& s : *q )
                    back = back || usesEdge( toProbe, s.edge );

                if( back )
                    continue;

                double l = pathLen( *topo, *q );

                if( l > bestLen )
                {
                    bestLen = l;
                    best = q;
                }
            }

            if( best )
                for( const PATH_STEP& s : *best )
                    legs.push_back( { s.edge, s.fwd, 0, 1 } );
        }
    }

    std::vector<SAMPLE> samples;
    double              probeS = NAN;

    if( pathFound )
    {
        double total = 0;

        for( const LEG& l : legs )
            total += topo->edges[l.edge].what == "track" ? std::abs( l.u1 - l.u0 ) * topo->edges[l.edge].len : 0;

        double step = std::max( 0.05, total / 400 );
        samples = sampleLegs( m, *topo, legs, step, probeLeg, probeS );

        if( probeLeg < 0 && !samples.empty() )
            probeS = 0;   // the probe is the start itself
    }

    // ---- signal
    if( wantSi && topo )
    {
        json sj;
        json rec = json::array();

        if( ends )
        {
            sj["driver"] = ends->driver.name;

            for( const TPIN& p : ends->receivers )
                rec.push_back( p.name );

            values.Add( "si", "driver", ends->driver.name, "", "computed", false );
        }

        sj["receivers"] = rec;

        if( pathFound && ends )
        {
            PATH_DELAY pd = PathDelay( *topo, toProbe );
            double     len = pd.len, td = pd.td;

            if( probeEdge >= 0 )
            {
                len += partial * topo->edges[probeEdge].len;
                td += partial * topo->edges[probeEdge].td;
            }

            sj["length_mm"] = R2( len );
            sj["flight_ps"] = R2( td * 1e12 );
            sj["vias"] = pd.vias;
            values.Add( "si", "length from driver", R2( len ), "mm", "computed", false );
            values.Add( "si", "flight time", R2( td * 1e12 ), "ps", stackFrom, stackAssumed );
        }

        // the nearest via of the reference's net: where the return current can change layer with the signal
        if( !sh.refs.empty() && !sh.refs.front().net.empty() )
        {
            double best = INFINITY;

            for( const PHYS_VIA& v : m.vias )
                if( v.net == sh.refs.front().net )
                    best = std::min( best, std::hypot( v.x - hit.p.x, v.y - hit.p.y ) );

            if( std::isfinite( best ) )
            {
                sj["return_via_mm"] = R2( best );
                values.Add( "si", "return via", R2( best ), "mm", "computed", false,
                            "the nearest " + Bare( sh.refs.front().net ) + " via" );
            }
        }

        // the gaps in the reference the line has run over from the driver to here
        int gaps = 0;

        if( pathFound && ends && std::isfinite( probeS ) )
        {
            std::map<int, std::optional<TRACE>> traces;
            std::optional<bool>                 prevCovered;   ///< a gap counts when the line runs off a plane into it

            for( const SAMPLE& s : samples )
            {
                if( s.s > probeS + 1e-9 )
                    break;

                if( !s.track )
                    continue;

                if( !traces.count( s.li ) )
                    traces[s.li] = TraceOn( su, m.copper[s.li].name );

                const std::optional<TRACE>& tr = traces[s.li];

                if( !tr || tr->reference.empty() )
                    continue;

                bool covered = false;

                for( const std::string& rl : tr->reference )
                {
                    int ri = m.LayerIndex( rl );

                    if( ri >= 0 && fillAt( m, ri, s.x, s.y ) )
                        covered = true;
                }

                if( prevCovered && *prevCovered && !covered )
                    gaps++;

                prevCovered = covered;
            }
        }

        sj["gaps_crossed"] = gaps;
        values.Add( "si", "reference gaps crossed", gaps, "", "computed", false, "from the driver to here" );
        out["si"] = sj;
    }

    // ---- the profile
    if( wantProfile && !samples.empty() )
    {
        json s = json::array(), lay = json::array(), path = json::array();
        json V = json::array(), I = json::array(), T = json::array(), Z = json::array();
        bool anyV = false, anyI = false, anyT = false, anyZ = false;

        for( const SAMPLE& q : samples )
        {
            s.push_back( R3( q.s ) );
            lay.push_back( m.copper[q.li].name );
            path.push_back( json::array( { R3( q.x ), R3( q.y ) } ) );

            if( ir )
            {
                DC_AT d = dcAt( m, *ir, q.li, q.x, q.y, q.track ? q.w : 0 );
                double v = std::isfinite( d.dropMv ) ? ir->volts - d.dropMv / 1000 : NAN;
                V.push_back( fin( std::isfinite( v ) ? R3( v * 1e4 ) / 1e4 : NAN ) );
                I.push_back( fin( std::isfinite( d.amps ) ? R3( d.amps * 1000 ) / 1000 : NAN ) );
                anyV = anyV || std::isfinite( v );
                anyI = anyI || std::isfinite( d.amps );
            }

            if( th )
            {
                double t = tempAt( q.li, q.x, q.y );
                T.push_back( fin( std::isfinite( t ) ? R2( t ) : NAN ) );
                anyT = anyT || std::isfinite( t );
            }

            if( wantSi )
            {
                Z.push_back( fin( std::isfinite( q.z0 ) ? R2( q.z0 ) : NAN ) );
                anyZ = anyZ || std::isfinite( q.z0 );
            }
        }

        json series = json::array();

        if( anyV )
            series.push_back( { { "name", "V" }, { "unit", "V" }, { "values", V } } );

        if( anyI )
            series.push_back( { { "name", "I" }, { "unit", "A" }, { "values", I } } );

        if( anyT )
            series.push_back( { { "name", "T" }, { "unit", "C" }, { "values", T } } );

        if( anyZ )
            series.push_back( { { "name", "Z0" }, { "unit", "ohm" }, { "values", Z } } );

        out["profile"] = { { "s_mm", s }, { "probe_s_mm", fin( std::isfinite( probeS ) ? R3( probeS ) : NAN ) },
                           { "layers", lay }, { "series", series }, { "path", path } };
    }
    else if( wantProfile && ( ir || ( wantSi && topo ) ) && !pathFound )
    {
        notes.push_back( "No profile: the net's copper could not be followed track by track from its "
                         + std::string( ir ? "source" : "driver" )
                         + " to the point (a pour or plane joins them, or it is not routed)." );
    }
    else if( wantProfile && !pathFound && !net.empty() )
    {
        notes.push_back( std::string( "No profile: " )
                         + ( wantSi ? "the net has no driver to start a path from (no output pin on it)."
                                    : "the net has no source to start a path from (no regulator output or connector)." ) );
    }

    // ---- every state the net can be in (driven high/low, released, pulled, floating, contention, analog range)
    const bool wantStates = !net.empty() && ( explicitAnalyses ? asked.count( "states" ) > 0 : true );

    if( wantStates )
    {
        NET_STATE_INPUT sin = boardNetStates( m, net, rq.value( "facts", json::object() ) );

        if( out.contains( "dc" ) && out["dc"].contains( "volts" ) && out["dc"]["volts"].is_number() )
            sin.measured = { out["dc"]["volts"].get<double>(), "DC solve" };

        NET_STATE_RESULT sr = NET_STATES::Analyze( sin );
        out["states"] = NET_STATES::ToJson( sr );

        for( const NET_STATE& st : sr.states )
        {
            std::string note;

            for( const NET_STATE_CURRENT& c : st.currents )
            {
                if( std::fabs( c.current ) < 1e-9 )
                    continue;

                note += ( note.empty() ? "" : "; " ) + c.pin + " " + Num( c.current * 1000, 3 ) + " mA";

                if( !c.note.empty() )
                    note += " (" + c.note + ")";
            }

            for( const std::string& c : st.conditions )
                note += ( note.empty() ? "" : "; " ) + c;

            json v = std::isfinite( st.voltage ) ? json( R3( st.voltage ) )
                     : ( std::isfinite( st.vmin ) && std::isfinite( st.vmax ) )
                             ? json( Num( st.vmin, 3 ) + " to " + Num( st.vmax, 3 ) )
                             : json( st.kind == "floating" ? "floating" : "unknown" );

            values.Add( "states", st.name, v, std::isfinite( st.voltage ) || std::isfinite( st.vmin ) ? "V" : "",
                        st.source.empty() ? "computed" : st.source, st.estimated, note );
        }

        for( const std::string& n : sr.notes )
            notes.push_back( n );
    }

    out["values"] = values.rows;
    out["assumed"] = assumed;
    out["notes"] = notes;
    return out;
}

} // namespace ANALYSIS
