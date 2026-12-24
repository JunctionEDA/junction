/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 3
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#include "retrace.h"

#include <unordered_map>
#include "bga_fanout.h"

#include <cmath>
#include <map>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <drc/drc_engine.h>
#include <drc/drc_rule.h>
#include <footprint.h>
#include <geometry/shape_segment.h>
#include <pad.h>
#include <pcb_track.h>
#include <project/net_settings.h>

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

struct P2
{
    double x = 0, y = 0;
};

double mm( int aNm ) { return aNm / 1e6; }
int    nm( double aMm ) { return (int) std::llround( aMm * 1e6 ); }
P2     sub( P2 a, P2 b ) { return { a.x - b.x, a.y - b.y }; }
double len( P2 v ) { return std::hypot( v.x, v.y ); }
bool   near_( P2 a, P2 b, double tol = 1e-4 ) { return std::abs( a.x - b.x ) <= tol && std::abs( a.y - b.y ) <= tol; }
double r6( double v ) { return std::round( v * 1e6 ) / 1e6; }
std::string str( const wxString& s ) { return std::string( s.ToUTF8() ); }

/// The two lines' crossing; false when they are parallel.
bool cross( P2 a0, P2 a1, P2 b0, P2 b1, P2& aOut )
{
    P2     r = sub( a1, a0 ), s = sub( b1, b0 );
    double den = r.x * s.y - r.y * s.x;

    if( std::abs( den ) < 1e-9 )
        return false;

    double t = ( ( b0.x - a0.x ) * s.y - ( b0.y - a0.y ) * s.x ) / den;
    aOut = { a0.x + t * r.x, a0.y + t * r.y };
    return true;
}

struct SEGI
{
    PCB_TRACK*  t = nullptr;
    std::string id, net, layer;
    PCB_LAYER_ID lid = UNDEFINED_LAYER;
    P2          a, b;
    double      w = 0;
    bool        arc = false;
};

/// diffpair.ts matchDpSuffix (NET_SETTINGS::MatchDiffPair: a pair named in the design, else the suffix rule).
int dpSuffix( const BOARD* aBoard, const std::string& aNet, std::string& aComplement )
{
    wxString comp, base;
    int      rv = aBoard->GetDesignSettings().m_NetSettings->MatchDiffPair( wxString::FromUTF8( aNet ), comp, base );
    aComplement = rv ? str( comp ) : std::string();
    return rv;
}

/// rule-resolver.ts pinnedOpt of the custom rule that sets this constraint, or aFallback when only implicit ones do.
double customRule( DRC_ENGINE* aEngine, DRC_CONSTRAINT_T aType, const BOARD_ITEM* aItem, PCB_LAYER_ID aLayer,
                   double aFallback )
{
    if( !aEngine )
        return aFallback;

    DRC_CONSTRAINT        c = aEngine->EvalRules( aType, aItem, nullptr, aLayer );
    const MINOPTMAX<int>& v = c.GetValue();
    DRC_RULE*             rule = v.HasOpt() ? c.GetOptRule() : c.GetMinRule();

    if( !rule || rule->IsImplicit() )
        return aFallback;

    int val = v.HasOpt() ? v.PinnedOpt() : ( v.HasMin() ? v.Min() : 0 );
    return val > 0 ? mm( val ) : aFallback;
}

} // namespace


RETRACE_PLAN Retrace( BOARD* aBoard, const RETRACE_OPTIONS& o )
{
    RETRACE_PLAN plan;
    bool         wantW = o.widths, wantG = o.gaps;
    std::set<std::string> netSet, idSet( o.ids.begin(), o.ids.end() );

    for( const std::string& n : o.nets )
        netSet.insert( n.rfind( "/", 0 ) == 0 ? n.substr( 1 ) : n );

    BOARD_DESIGN_SETTINGS& bds = aBoard->GetDesignSettings();
    DRC_ENGINE*            eng = bds.m_DRCEngine.get();

    if( eng && !eng->RulesValid() )
    {
        try
        {
            eng->InitEngine( aBoard->GetDesignRulesPath() );
        }
        catch( ... )
        {
        }
    }

    auto ruleWidth = [&]( const SEGI& g ) -> double
    {
        NET_SIZES   nc = NetSizes( aBoard, g.net );
        std::string comp;
        bool        pair = dpSuffix( aBoard, g.net, comp ) != 0 && nc.dpWidth > 0;
        double      base = pair ? nc.dpWidth : ( nc.track > 0 ? nc.track : NetSizes( aBoard, "" ).track );
        return customRule( eng, TRACK_WIDTH_CONSTRAINT, g.t, g.lid, base );
    };

    auto ruleGap = [&]( const SEGI& g ) -> double
    {
        NET_SIZES nc = NetSizes( aBoard, g.net );
        double    v = customRule( eng, DIFF_PAIR_GAP_CONSTRAINT, g.t, g.lid, nc.dpGap > 0 ? nc.dpGap : 0 );
        return v > 0 ? v : -1;
    };

    std::vector<SEGI> all;

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() != PCB_TRACE_T && t->Type() != PCB_ARC_T )
            continue;

        SEGI g;
        g.t = t;
        g.id = str( t->m_Uuid.AsString() );
        g.net = t->GetNetCode() > 0 ? str( t->GetNetname() ) : std::string();
        g.lid = t->GetLayer();
        g.layer = str( BOARD::GetStandardLayerName( g.lid ) );
        g.a = { mm( t->GetStart().x ), mm( t->GetStart().y ) };
        g.b = { mm( t->GetEnd().x ), mm( t->GetEnd().y ) };
        g.w = mm( t->GetWidth() );
        g.arc = t->Type() == PCB_ARC_T;
        all.push_back( g );
    }

    auto bare = []( const std::string& n ) { return n.rfind( "/", 0 ) == 0 ? n.substr( 1 ) : n; };
    std::vector<SEGI*> picked;

    for( SEGI& g : all )
    {
        if( !g.net.empty() && ( idSet.empty() || idSet.count( g.id ) ) && ( netSet.empty() || netSet.count( bare( g.net ) ) ) )
            picked.push_back( &g );
    }

    // the pairs' partners come along: retracing one side of a pair moves both
    if( wantG )
    {
        std::set<std::string> have, nets;
        std::vector<std::string> netList;

        for( SEGI* g : picked )
        {
            have.insert( g->id );

            if( nets.insert( g->net ).second )
                netList.push_back( g->net );
        }

        for( const std::string& net : std::vector<std::string>( netList ) )
        {
            std::string comp;

            if( dpSuffix( aBoard, net, comp ) && !comp.empty() && !nets.count( comp ) )
                nets.insert( comp );
        }

        for( SEGI& g : all )
        {
            std::string comp;

            if( have.count( g.id ) || !nets.count( g.net ) || !dpSuffix( aBoard, g.net, comp ) )
                continue;

            bool ok = idSet.empty();

            for( SEGI* p : picked )
            {
                std::string pc;
                dpSuffix( aBoard, p->net, pc );

                if( !ok && p->layer == g.layer && pc == g.net )
                    ok = true;
            }

            if( ok )
            {
                picked.push_back( &g );
                have.insert( g.id );
            }
        }
    }

    // the new state of each changed track, by id, in the order first touched
    std::map<std::string, size_t> outAt;
    auto nodeOf = [&]( const SEGI& g ) -> RETRACE_ITEM&
    {
        auto it = outAt.find( g.id );

        if( it != outAt.end() )
            return plan.changed[it->second];

        RETRACE_ITEM n;
        n.id = g.id; n.net = g.net; n.layer = g.layer; n.arc = g.arc;
        n.x1 = g.a.x; n.y1 = g.a.y; n.x2 = g.b.x; n.y2 = g.b.y; n.width = g.w;
        outAt[g.id] = plan.changed.size();
        plan.changed.push_back( n );
        return plan.changed.back();
    };
    auto setPt = [&]( RETRACE_ITEM& n, bool aStart, P2 p )
    {
        ( aStart ? n.x1 : n.x2 ) = r6( p.x );
        ( aStart ? n.y1 : n.y2 ) = r6( p.y );
    };

    // clearance: the copper of other nets (pads, vias, tracks; not zones), binned on a 2 mm grid
    struct COND
    {
        BOARD_CONNECTED_ITEM* item;
        std::string           net, kind, id;
        BOX2I                 bbox;
        double                clr;
    };
    std::vector<COND>             conds;
    std::map<std::string, double> clrOf;
    double                        maxClr = 0;

    auto netClr = [&]( const std::string& n ) -> double
    {
        auto it = clrOf.find( n );

        if( it != clrOf.end() )
            return it->second;

        double c = NetSizes( aBoard, n ).clearance;
        clrOf[n] = c;
        maxClr = std::max( maxClr, c );
        return c;
    };

    auto addCond = [&]( BOARD_CONNECTED_ITEM* aItem, const char* aKind )
    {
        std::string n = aItem->GetNetCode() > 0 ? str( aItem->GetNetname() ) : "";

        if( n.empty() )
            return;

        conds.push_back( { aItem, n, aKind, str( aItem->m_Uuid.AsString() ), aItem->GetBoundingBox(), netClr( n ) } );
    };

    for( PCB_TRACK* t : aBoard->Tracks() )
        addCond( t, t->Type() == PCB_VIA_T ? "via" : "track" );

    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        for( PAD* p : fp->Pads() )
            addCond( p, "pad" );
    }

    const int64_t                                    CELL = 2000000;   // 2 mm
    std::unordered_map<int64_t, std::vector<size_t>> bins;
    auto key = []( int64_t ix, int64_t iy ) { return ( ix << 32 ) ^ ( iy & 0xffffffff ); };
    auto cellOf = [&]( int v ) { return (int64_t) std::floor( (double) v / CELL ); };

    for( size_t i = 0; i < conds.size(); ++i )
    {
        const BOX2I& bb = conds[i].bbox;

        for( int64_t ix = cellOf( bb.GetLeft() ); ix <= cellOf( bb.GetRight() ); ++ix )
            for( int64_t iy = cellOf( bb.GetTop() ); iy <= cellOf( bb.GetBottom() ); ++iy )
                bins[key( ix, iy )].push_back( i );
    }

    std::vector<int> seen( conds.size(), 0 );
    int              stamp = 0;

    auto conflict = [&]( const std::string& net, PCB_LAYER_ID layer, P2 a, P2 b, double w, const std::set<std::string>& ignore ) -> std::string
    {
        SHAPE_SEGMENT shape( VECTOR2I( nm( a.x ), nm( a.y ) ), VECTOR2I( nm( b.x ), nm( b.y ) ), nm( w ) );
        BOX2I         bb = shape.BBox();
        double        myClr = netClr( net );
        BOX2I         area = bb;
        area.Inflate( nm( std::max( myClr, maxClr ) ) + 1 );
        stamp++;

        // the closest offender is named (then pad, via, track, then by net), so both engines name the same one
        auto rank = []( const std::string& k ) { return k == "pad" ? 0 : k == "via" ? 1 : 2; };
        const COND* best = nullptr;
        double      bestGap = 0, bestNeed = 0;

        for( int64_t ix = cellOf( area.GetLeft() ); ix <= cellOf( area.GetRight() ); ++ix )
        {
            for( int64_t iy = cellOf( area.GetTop() ); iy <= cellOf( area.GetBottom() ); ++iy )
            {
                auto bin = bins.find( key( ix, iy ) );

                if( bin == bins.end() )
                    continue;

                for( size_t i : bin->second )
                {
                    if( seen[i] == stamp )
                        continue;

                    seen[i] = stamp;
                    const COND& c = conds[i];

                    if( c.net == net || ignore.count( c.id ) || !c.item->IsOnLayer( layer ) )
                        continue;

                    double need = std::max( myClr, c.clr );
                    BOX2I  grown = bb;
                    grown.Inflate( nm( need ) + 1 );

                    if( !grown.Intersects( c.bbox ) )
                        continue;

                    std::shared_ptr<SHAPE> other = c.item->GetEffectiveShape( layer );
                    int                    actual = 0;

                    if( !shape.Collide( other.get(), nm( need - 1e-4 ), &actual ) )
                        continue;

                    double gap = std::round( mm( actual ) * 1000 ) / 1000;

                    // gaps within 1.5 um count as equal (each engine rounds a moved end its own way)
                    bool tie = std::abs( gap - bestGap ) <= 0.0015;

                    if( !best || ( !tie && gap < bestGap )
                        || ( tie && ( rank( c.kind ) < rank( best->kind ) || ( rank( c.kind ) == rank( best->kind ) && c.net < best->net ) ) ) )
                    {
                        best = &c;
                        bestGap = gap;
                        bestNeed = need;
                    }
                }
            }
        }

        if( !best )
            return std::string();

        std::string what = best->kind == "pad" ? "a pad" : best->kind == "via" ? "a via" : "a track";
        return what + " of " + best->net + " would be " + JsNumber( bestGap ) + " mm away (clearance " + JsNumber( bestNeed ) + " mm)";
    };

    // 1. gaps: the coupled runs of each pair on each layer
    std::map<std::string, std::pair<P2, P2>> moved;
    std::vector<std::string>                 movedOrder;
    auto setMoved = [&]( const std::string& id, P2 a, P2 b )
    {
        if( !moved.count( id ) )
            movedOrder.push_back( id );

        moved[id] = { a, b };
    };

    auto neck = [&]( const SEGI& g, P2 from, P2 to )
    {
        RETRACE_ITEM n;
        n.net = g.net; n.layer = g.layer; n.width = g.w;   // the run's width as it stood (a clone of its node)

        n.x1 = r6( from.x ); n.y1 = r6( from.y ); n.x2 = r6( to.x ); n.y2 = r6( to.y );
        plan.added.push_back( n );
    };

    if( wantG )
    {
        std::vector<std::string>                 netOrder;
        std::map<std::string, std::vector<SEGI*>> byNet;

        for( SEGI* g : picked )
        {
            if( g->arc )
                continue;

            if( !byNet.count( g->net ) )
                netOrder.push_back( g->net );

            byNet[g->net].push_back( g );
        }

        for( const std::string& net : netOrder )
        {
            std::string comp;
            int         rv = dpSuffix( aBoard, net, comp );

            if( !( rv > 0 ) || comp.empty() || !byNet.count( comp ) )
                continue;

            std::vector<SEGI*>& segs = byNet[net];
            std::vector<SEGI*>& other = byNet[comp];
            double              gap = ruleGap( *segs[0] );

            if( gap < 0 )
                continue;

            bool any = false;

            for( SEGI* p : segs )
            {
                P2     dp = sub( p->b, p->a );
                double lp = len( dp );

                if( lp < 0.05 )
                    continue;

                P2     u{ dp.x / lp, dp.y / lp }, nrm{ -u.y, u.x };
                SEGI*  best = nullptr;
                double bestD = INFINITY;

                for( SEGI* q : other )
                {
                    if( q->layer != p->layer )
                        continue;

                    P2     dq = sub( q->b, q->a );
                    double lq = len( dq );

                    if( lq < 0.05 )
                        continue;

                    if( std::abs( ( u.x * dq.y - u.y * dq.x ) / lq ) > 0.01 )
                        continue;   // parallel within 0.6°

                    double d = ( q->a.x - p->a.x ) * nrm.x + ( q->a.y - p->a.y ) * nrm.y;
                    double t0 = ( q->a.x - p->a.x ) * u.x + ( q->a.y - p->a.y ) * u.y;
                    double t1 = ( q->b.x - p->a.x ) * u.x + ( q->b.y - p->a.y ) * u.y;
                    double ov = std::min( lp, std::max( t0, t1 ) ) - std::max( 0.0, std::min( t0, t1 ) );

                    if( ov < 0.5 * std::min( lp, lq ) )
                        continue;

                    double pitch = std::abs( d );

                    if( pitch > 4 * ( gap + std::max( p->w, q->w ) ) )
                        continue;

                    if( pitch < bestD )
                    {
                        bestD = pitch;
                        best = q;
                    }
                }

                if( !best )
                    continue;

                SEGI*  q = best;
                double wp = wantW ? ruleWidth( *p ) : p->w, wq = wantW ? ruleWidth( *q ) : q->w;
                double want = gap + ( wp + wq ) / 2;
                double sd = ( q->a.x - p->a.x ) * nrm.x + ( q->a.y - p->a.y ) * nrm.y;
                double side = sd > 0 ? 1 : sd < 0 ? -1 : 1;
                double delta = ( want - bestD ) / 2;

                if( std::abs( delta ) < 0.0005 )
                {
                    any = true;
                    continue;
                }

                P2 offP{ -side * nrm.x * delta, -side * nrm.y * delta }, offQ{ side * nrm.x * delta, side * nrm.y * delta };
                P2 pa{ p->a.x + offP.x, p->a.y + offP.y }, pb{ p->b.x + offP.x, p->b.y + offP.y };
                P2 qa{ q->a.x + offQ.x, q->a.y + offQ.y }, qb{ q->b.x + offQ.x, q->b.y + offQ.y };
                std::set<std::string> ig{ p->id, q->id };
                std::string why = conflict( p->net, p->lid, pa, pb, wp, ig );

                if( why.empty() )
                    why = conflict( q->net, q->lid, qa, qb, wq, ig );

                if( !why.empty() )
                {
                    plan.skipped.push_back( { p->id, p->net, p->layer, "gap", why } );
                    continue;
                }

                setMoved( p->id, pa, pb );
                setMoved( q->id, qa, qb );
                plan.rows.push_back( { p->id, p->net + " / " + q->net, p->layer, "gap", r6( bestD - ( p->w + q->w ) / 2 ), r6( gap ) } );
                any = true;
            }

            if( any )
                plan.pairs++;
        }

        // the joints: a moved run's end that a neighbour shared follows it
        auto ends = [&]( const SEGI& g ) -> std::pair<P2, P2>
        {
            auto m = moved.find( g.id );
            return m != moved.end() ? m->second : std::make_pair( g.a, g.b );
        };

        std::map<std::string, std::vector<SEGI*>> byNetAll;

        for( SEGI& g : all )
            byNetAll[g.net].push_back( &g );

        std::set<std::string> done;

        for( const std::string& id : movedOrder )
        {
            const std::pair<P2, P2>& m = moved[id];
            SEGI* g = nullptr;

            for( SEGI& x : all )
            {
                if( x.id == id )
                {
                    g = &x;
                    break;
                }
            }

            std::vector<SEGI*>& nb = byNetAll[g->net];

            for( int e = 0; e < 2; ++e )
            {
                P2          old = e == 0 ? g->a : g->b, now = e == 0 ? m.first : m.second;
                std::string key = e == 0 ? "start" : "end";

                if( done.count( id + ":" + key ) )
                    continue;

                bool joined = false;
                P2   at = now;

                for( SEGI* h : nb )
                {
                    if( h->id == g->id || h->layer != g->layer )
                        continue;

                    for( int he = 0; he < 2; ++he )
                    {
                        P2          hEnd = he == 0 ? h->a : h->b;
                        std::string hKey = he == 0 ? "start" : "end";

                        if( !near_( hEnd, old ) )
                            continue;

                        joined = true;

                        if( moved.count( h->id ) )
                        {
                            // both moved: meet where their new lines cross
                            std::pair<P2, P2> hn = ends( *h );
                            P2 hNow = hKey == "start" ? hn.first : hn.second, x;

                            if( cross( m.first, m.second, hn.first, hn.second, x ) && len( sub( x, now ) ) < 5 * ( g->w + 0.5 ) )
                            {
                                at = x;
                                setPt( nodeOf( *h ), hKey == "start", x );
                            }
                            else
                            {
                                setPt( nodeOf( *h ), hKey == "start", hNow );

                                if( !near_( hNow, now ) )
                                    neck( *g, now, hNow );
                            }

                            done.insert( h->id + ":" + hKey );
                        }
                        else if( !h->arc )
                        {
                            setPt( nodeOf( *h ), hKey == "start", now );   // stretch the neighbour to the run's new end
                        }
                        else if( !near_( old, now ) )
                        {
                            neck( *g, now, old );   // an arc keeps its shape: a neck back to it
                        }
                    }
                }

                setPt( nodeOf( *g ), key == "start", at );
                done.insert( id + ":" + key );

                if( !joined && !near_( old, now ) )
                    neck( *g, now, old );   // a pad or a via: a neck back to it
            }
        }
    }

    // 2. widths
    if( wantW )
    {
        for( SEGI* g : picked )
        {
            double want = ruleWidth( *g );

            if( std::abs( want - g->w ) < 0.0005 )
                continue;

            P2   a = g->a, b = g->b;
            auto it = outAt.find( g->id );

            if( it != outAt.end() )
            {
                a = { plan.changed[it->second].x1, plan.changed[it->second].y1 };
                b = { plan.changed[it->second].x2, plan.changed[it->second].y2 };
            }

            if( want > g->w && !g->arc )
            {
                std::string why = conflict( g->net, g->lid, a, b, want, { g->id } );

                if( !why.empty() )
                {
                    plan.skipped.push_back( { g->id, g->net, g->layer, "width", why } );
                    continue;
                }
            }

            nodeOf( *g ).width = r6( want );
            plan.rows.push_back( { g->id, g->net, g->layer, "width", g->w, r6( want ) } );
        }
    }

    // a neck of no length is no change
    std::vector<RETRACE_ITEM> added;

    for( const RETRACE_ITEM& n : plan.added )
    {
        if( std::hypot( n.x1 - n.x2, n.y1 - n.y2 ) > 1e-4 )
            added.push_back( n );
    }

    plan.added = added;

    int nw = 0, ng = 0;

    for( const RETRACE_ROW& r : plan.rows )
        ( r.what == "width" ? nw : ng )++;

    std::string parts;

    if( nw )
        parts = std::to_string( nw ) + " track width" + ( nw == 1 ? "" : "s" );

    if( ng )
        parts += ( parts.empty() ? "" : ", " ) + std::to_string( ng ) + " pair gap" + ( ng == 1 ? "" : "s" );

    plan.label = "Retrace " + ( parts.empty() ? std::string( "nothing" ) : parts );
    plan.tracks = (int) picked.size();
    return plan;
}


json RetracePlanJson( const RETRACE_PLAN& aPlan )
{
    auto item = []( const RETRACE_ITEM& n )
    {
        json j = { { "start", { n.x1, n.y1 } }, { "end", { n.x2, n.y2 } }, { "width", n.width }, { "layer", n.layer }, { "net", n.net } };

        if( !n.id.empty() )
            j["id"] = n.id;

        if( n.arc )
            j["arc"] = true;

        return j;
    };

    json changed = json::array(), added = json::array(), rows = json::array(), skipped = json::array();

    for( const RETRACE_ITEM& n : aPlan.changed )
        changed.push_back( item( n ) );

    for( const RETRACE_ITEM& n : aPlan.added )
        added.push_back( item( n ) );

    for( const RETRACE_ROW& r : aPlan.rows )
        rows.push_back( { { "id", r.id }, { "net", r.net }, { "layer", r.layer }, { "what", r.what }, { "from", r.from }, { "to", r.to } } );

    for( const RETRACE_SKIP& r : aPlan.skipped )
        skipped.push_back( { { "id", r.id }, { "net", r.net }, { "layer", r.layer }, { "what", r.what }, { "reason", r.reason } } );

    return { { "changed", changed }, { "added", added }, { "rows", rows }, { "skipped", skipped }, { "label", aPlan.label },
             { "tracks", aPlan.tracks }, { "pairs", aPlan.pairs } };
}


json RetraceJson( BOARD* aBoard, const json& aRequest )
{
    RETRACE_OPTIONS o;

    auto strings = [&]( const char* aKey, std::vector<std::string>& aOut )
    {
        if( aRequest.contains( aKey ) && aRequest[aKey].is_array() )
        {
            for( const json& v : aRequest[aKey] )
            {
                if( v.is_string() )
                    aOut.push_back( v.get<std::string>() );
            }
        }
    };

    strings( "ids", o.ids );
    strings( "nets", o.nets );
    o.widths = aRequest.value( "widths", true );
    o.gaps = aRequest.value( "gaps", true );
    return RetracePlanJson( Retrace( aBoard, o ) );
}

} // namespace ANALYSIS
