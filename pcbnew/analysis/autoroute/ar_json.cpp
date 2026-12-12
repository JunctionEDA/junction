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

// The autorouter's options and result as JSON: the shapes of route.ts RouteOptions and RouteResult.  A result's
// items carry plain numbers (the web builds its nodes from them, the desktop its tracks and vias).

#include <algorithm>
#include <cctype>
#include <cstring>

#include "ar_router.h"
#include "../analysis_job.h"

namespace ANALYSIS
{
namespace AR
{

using OJ = nlohmann::ordered_json;
using J = nlohmann::json;

namespace
{

void flag( const OJ& j, const char* key, bool& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_boolean() )
        out = it->get<bool>();
}

void number( const OJ& j, const char* key, std::optional<double>& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_number() )
        out = it->get<double>();
}

void number( const OJ& j, const char* key, double& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_number() )
        out = it->get<double>();
}

void whole( const OJ& j, const char* key, std::optional<int>& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_number() )
        out = (int) it->get<double>();
}

bool strings( const OJ& j, const char* key, std::vector<std::string>& out )
{
    auto it = j.find( key );

    if( it == j.end() || !it->is_array() )
        return false;

    out.clear();

    for( const OJ& v : *it )
    {
        if( v.is_string() )
            out.push_back( v.get<std::string>() );
    }

    return true;
}

bool box( const OJ& j, Box& out )
{
    if( !j.is_array() || j.size() < 4 )
        return false;

    for( int i = 0; i < 4; i++ )
    {
        if( !j[i].is_number() )
            return false;

        out[i] = j[i].get<double>();
    }

    return true;
}

template <typename T>
void put( J& j, const char* key, const std::optional<T>& v )
{
    if( v )
        j[key] = *v;
}

J pt( const Pt& p )
{
    return J::array( { p[0], p[1] } );
}

} // namespace

RouteOptions OptionsFromJson( const OJ& j )
{
    RouteOptions o;

    if( !j.is_object() )
        return o;

    flag( j, "edgeRuns", o.edgeRuns );

    if( auto it = j.find( "fence" ); it != j.end() )
    {
        if( it->is_boolean() )
        {
            o.fenceOff = !it->get<bool>();
        }
        else if( it->is_object() )
        {
            number( *it, "spacing", o.fenceSpacing );
            strings( *it, "nets", o.fenceNets );

            if( auto rv = it->find( "returnVias" ); rv != it->end() && rv->is_boolean() )
                o.fenceReturnVias = rv->get<bool>();
        }
    }

    if( auto it = j.find( "separate" ); it != j.end() )
    {
        if( it->is_boolean() )
        {
            o.separateOff = !it->get<bool>();
        }
        else if( it->is_object() )
        {
            number( *it, "quiet", o.sepQuiet );
            number( *it, "noisy", o.sepNoisy );
            number( *it, "nearPads", o.sepNearPads );
        }
    }

    o.hasNets = strings( j, "nets", o.nets );
    strings( j, "layers", o.layers );
    flag( j, "allowVias", o.allowVias );
    flag( j, "ripUp", o.ripUp );

    if( auto it = j.find( "ripup" ); it != j.end() && it->is_string() )
        o.ripup = it->get<std::string>();

    whole( j, "passes", o.passes );
    number( j, "pitch", o.pitch );

    if( auto it = j.find( "weights" ); it != j.end() && it->is_object() )
    {
        number( *it, "length", o.wLength );
        number( *it, "via", o.wVia );
        number( *it, "bend45", o.wBend45 );
        number( *it, "bend90", o.wBend90 );
        number( *it, "wrongDir", o.wWrongDir );
        number( *it, "viaLevel", o.wViaLevel );
        number( *it, "extraLevels", o.wExtraLevels );
        number( *it, "mitre", o.wMitre );
    }

    number( j, "signalWidth", o.signalWidth );
    number( j, "powerWidth", o.powerWidth );
    flag( j, "impedance", o.impedance );
    flag( j, "splitPairs", o.splitPairs );
    flag( j, "fanoutVias", o.fanoutVias );

    if( auto it = j.find( "plan" ); it != j.end() )
    {
        PlanOptions& q = o.plan;

        if( it->is_boolean() )
        {
            q.on = it->get<bool>();
        }
        else if( it->is_object() )
        {
            q.on = true;
            number( *it, "tile", q.tile );
            number( *it, "iters", q.iters );
            number( *it, "layerCost", q.layerCost );
            number( *it, "outside", q.outside );
            number( *it, "open", q.open );
            number( *it, "ring", q.ring );
            flag( *it, "mask", q.mask );
            flag( *it, "vias", q.vias );
            flag( *it, "strict", q.strict );
            flag( *it, "order", q.order );
            flag( *it, "rip", q.rip );

            if( auto st = it->find( "steer" ); st != it->end() && st->is_string() )
                q.steer = st->get<std::string>();

            if( auto ps = it->find( "paths" ); ps != it->end() && ps->is_object() )
            {
                q.hasPaths = true;

                for( auto net = ps->begin(); net != ps->end(); ++net )
                {
                    std::vector<std::vector<PathPt>> paths;

                    if( net.value().is_array() )
                    {
                        for( const OJ& path : net.value() )
                        {
                            std::vector<PathPt> pts;

                            if( path.is_array() )
                            {
                                for( const OJ& p : path )
                                {
                                    if( !p.is_array() || p.size() < 2 || !p[0].is_number() || !p[1].is_number() )
                                        continue;

                                    PathPt q2;
                                    q2.x = p[0].get<double>();
                                    q2.y = p[1].get<double>();

                                    if( p.size() > 2 && p[2].is_number() )
                                    {
                                        q2.isNum = true;
                                        q2.num = p[2].get<double>();
                                    }
                                    else if( p.size() > 2 && p[2].is_string() )
                                    {
                                        q2.name = p[2].get<std::string>();
                                    }

                                    pts.push_back( q2 );
                                }
                            }

                            paths.push_back( pts );
                        }
                    }

                    q.paths.set( net.key(), paths );
                }
            }
        }
    }

    if( auto it = j.find( "escapes" ); it != j.end() )
    {
        if( it->is_boolean() )
        {
            o.escapesSet = true;
            o.escapesOff = !it->get<bool>();
        }
        else if( it->is_number() )
        {
            o.escapesSet = true;
            o.escapeDepth = it->get<double>();
        }
        else if( it->is_object() )
        {
            o.escapesSet = true;
            number( *it, "depth", o.escapeDepth );
            number( *it, "spread", o.escapeSpread );
            flag( *it, "small", o.escapeSmall );
        }
    }

    o.hasEscapeRows = strings( j, "escapeRows", o.escapeRows );

    if( auto it = j.find( "fanoutLanes" ); it != j.end() )
    {
        if( it->is_boolean() )
            o.fanoutLanesOff = !it->get<bool>();
        else if( it->is_number() )
            o.fanoutLanes = it->get<double>();
    }

    flag( j, "matchLengths", o.matchLengths );

    if( auto it = j.find( "match" ); it != j.end() && it->is_array() )
    {
        for( const OJ& g : *it )
        {
            if( !g.is_object() )
                continue;

            MatchSpec spec;
            strings( g, "nets", spec.nets );
            number( g, "tolerance", spec.tolerance );
            number( g, "length", spec.length );
            o.match.push_back( spec );
        }
    }

    number( j, "skewTolerance", o.skewTolerance );
    number( j, "maxAmplitude", o.maxAmplitude );
    flag( j, "pairs", o.pairs );
    number( j, "pairGap", o.pairGap );
    flag( j, "pairEscape", o.pairEscape );
    number( j, "maxUncoupled", o.maxUncoupled );
    flag( j, "fewerVias", o.fewerVias );
    number( j, "maxViasPerConnection", o.maxViasPerConnection );
    number( j, "antennaBand", o.antennaBand );
    flag( j, "smallVias", o.smallVias );
    flag( j, "bundle", o.bundle );
    flag( j, "planarFirst", o.planarFirst );
    number( j, "timeMs", o.timeMs );
    flag( j, "zones", o.zones );
    flag( j, "joinOwn", o.joinOwn );

    if( auto it = j.find( "groups" ); it != j.end() && it->is_object() )
    {
        for( auto g = it->begin(); g != it->end(); ++g )
        {
            std::vector<std::string> refs;

            if( g.value().is_array() )
            {
                for( const OJ& r : g.value() )
                {
                    if( r.is_string() )
                        refs.push_back( r.get<std::string>() );
                }
            }

            o.groups.set( g.key(), refs );
        }
    }

    flag( j, "groupsFirst", o.groupsFirst );
    flag( j, "criticalFirst", o.criticalFirst );
    flag( j, "splitPlaneEnds", o.splitPlaneEnds );
    flag( j, "planeShortcuts", o.planeShortcuts );
    flag( j, "planeDrops", o.planeDrops );
    number( j, "planeCost", o.planeCost );
    flag( j, "planes", o.planes );
    strings( j, "order", o.order );

    if( auto it = j.find( "netOpts" ); it != j.end() && it->is_object() )
    {
        for( auto n = it->begin(); n != it->end(); ++n )
        {
            const OJ& v = n.value();
            NetPlan   np;

            if( v.is_object() )
            {
                strings( v, "layers", np.layers );
                number( v, "width", np.width );
                number( v, "impedance", np.impedance );
                number( v, "priority", np.priority );
                number( v, "maxVias", np.maxVias );

                if( auto av = v.find( "allowVias" ); av != v.end() && av->is_boolean() )
                    np.allowVias = av->get<bool>();

                if( auto k = v.find( "kind" ); k != v.end() && k->is_string() )
                    np.kind = k->get<std::string>();

                for( const char* key : { "avoid", "viaAvoid" } )
                {
                    if( auto a = v.find( key ); a != v.end() && a->is_array() )
                    {
                        for( const OJ& b : *a )
                        {
                            Box bx{};

                            if( box( b, bx ) )
                                ( std::string( key ) == "avoid" ? np.avoid : np.viaAvoid ).push_back( bx );
                        }
                    }
                }
            }

            o.netOpts.set( n.key(), np );
        }
    }

    if( auto it = j.find( "keepouts" ); it != j.end() && it->is_array() )
    {
        for( const OJ& k : *it )
        {
            KeepoutSpec spec;

            if( !k.is_object() || !k.contains( "box" ) || !box( k["box"], spec.box ) )
                continue;

            strings( k, "layers", spec.layers );
            o.keepouts.push_back( spec );
        }
    }

    flag( j, "explain", o.explain );
    flag( j, "stitch", o.stitch );
    flag( j, "precheck", o.precheck );
    flag( j, "earlyStop", o.earlyStop );
    flag( j, "retryOpen", o.retryOpen );

    // pours: boolean | { nets, currents, tempRise, minCurrent, ground, stitchSpacing, stitch }
    if( auto it = j.find( "pours" ); it != j.end() )
    {
        if( it->is_boolean() )
        {
            o.pours.on = it->get<bool>();
        }
        else if( it->is_object() )
        {
            o.pours.on = true;
            o.pours.hasNets = strings( *it, "nets", o.pours.nets );
            number( *it, "tempRise", o.pours.tempRise );
            number( *it, "minCurrent", o.pours.minCurrent );
            number( *it, "stitchSpacing", o.pours.stitchSpacing );
            flag( *it, "ground", o.pours.ground );
            flag( *it, "stitch", o.pours.stitch );

            if( auto c = it->find( "currents" ); c != it->end() && c->is_object() )
            {
                for( auto n = c->begin(); n != c->end(); ++n )
                {
                    if( n.value().is_number() )
                        o.pours.currents.set( n.key(), n.value().get<double>() );
                }
            }
        }
    }
    whole( j, "connRips", o.connRips );
    whole( j, "blockerRips", o.blockerRips );

    if( auto it = j.find( "view" ); it != j.end() && it->is_object() )
    {
        o.view.on = true;

        if( auto r = it->find( "ref" ); r != it->end() && r->is_string() )
            o.view.ref = r->get<std::string>();

        if( auto b = it->find( "box" ); b != it->end() )
        {
            Box bx{};

            if( box( *b, bx ) )
                o.view.box = bx;
        }

        if( auto d = it->find( "depths" ); d != it->end() && d->is_array() )
        {
            for( const OJ& v : *d )
            {
                if( v.is_number() )
                    o.view.depths.push_back( v.get<double>() );
            }
        }

        number( *it, "margin", o.view.margin );
    }

    return o;
}

J ResultToJson( const RouteResult& R )
{
    J j = J::object();
    J items = J::array();

    for( const RouteItem& it : R.items )
    {
        if( it.via )
        {
            items.push_back( { { "kind", "via" }, { "x", it.x1 }, { "y", it.y1 }, { "size", it.size }, { "drill", it.drill },
                               { "span", it.span }, { "netName", it.net }, { "conn", it.conn } } );
        }
        else
        {
            items.push_back( { { "kind", "segment" }, { "x1", it.x1 }, { "y1", it.y1 }, { "x2", it.x2 }, { "y2", it.y2 },
                               { "width", it.width }, { "layer", it.layer }, { "netName", it.net }, { "conn", it.conn } } );
        }
    }

    j["items"] = items;
    j["total"] = R.total;
    j["routed"] = R.routed;
    J failed = J::array();

    for( const Failed& f : R.failed )
        failed.push_back( { { "net", f.net }, { "a", pt( f.a ) }, { "b", pt( f.b ) } } );

    j["failed"] = failed;
    j["segments"] = R.segments;
    j["vias"] = R.vias;
    j["length"] = R.length;
    j["ms"] = R.ms;
    j["passes"] = R.passes;
    j["log"] = R.log;
    J sealed = J::array();

    for( const SealedReport& sr : R.sealed )
        sealed.push_back( { { "net", sr.net }, { "pad", sr.pad }, { "at", pt( sr.p ) }, { "detail", sr.detail } } );

    j["sealed"] = sealed;
    J hits = J::array();

    for( const SelfCheckHit& h : R.selfCheck )
        hits.push_back( { { "net", h.net }, { "against", h.other }, { "gap", h.gap }, { "need", h.need } } );

    j["selfCheck"] = { { "checked", R.selfChecked }, { "removed", hits } };

    if( !R.stopped.empty() )
        j["stopped"] = R.stopped;

    if( R.failedFirst.rounds )
        j["failedFirst"] = { { "rounds", R.failedFirst.rounds }, { "kept", R.failedFirst.kept }, { "open", { R.failedFirst.open[0], R.failedFirst.open[1] } } };

    if( R.layersOpened.tried )
        j["layersOpened"] = { { "layers", R.layersOpened.layers }, { "kept", R.layersOpened.kept }, { "open", { R.layersOpened.open[0], R.layersOpened.open[1] } } };

    j["zoneEnds"] = R.zoneEnds;
    j["zoneCovered"] = R.zoneCovered;

    if( !R.pours.empty() || !R.pourNets.empty() )
    {
        J zones = J::array();

        for( const PlannedPour& p : R.pours )
        {
            J polys = J::array();

            for( const std::vector<Pt>& q : p.polygons )
            {
                J pts = J::array();

                for( const Pt& v : q )
                    pts.push_back( { r6( v[0] ), r6( v[1] ) } );

                polys.push_back( pts );
            }

            const char* conn = p.padConnection == 0 ? "none" : p.padConnection == 2 ? "solid" : p.padConnection == 3 ? "thermal_tht" : "thermal";
            zones.push_back( { { "netName", p.net }, { "role", p.role }, { "layer", p.layer }, { "outline", polys[0] },
                               { "holes", J( polys.begin() + 1, polys.end() ) }, { "priority", p.priority }, { "clearance", p.clearance },
                               { "minThickness", p.minThickness }, { "thermalGap", p.thermalGap }, { "spokeWidth", p.spokeWidth },
                               { "padConnection", conn } } );
        }

        j["zones"] = zones;
        J nets = J::array();

        for( const PourNetReport& r : R.pourNets )
        {
            J o = { { "net", r.net }, { "role", r.role }, { "layers", r.layers } };

            if( r.role == "power" )
            {
                o["current"] = jsFixed( r.current, 3 );
                o["source"] = r.source;
                o["tempRise"] = r.rise;
                o["width"] = r.width;
                o["laidWidth"] = r.laidWidth;
                o["viaAmps"] = jsFixed( r.viaAmps, 3 );
                o["viasWanted"] = r.viasWanted;
                o["viasPlaced"] = r.viasPlaced;

                if( !r.plane.empty() )
                    o["plane"] = r.plane[0];
            }

            o["stitchVias"] = r.stitchVias;
            o["notes"] = r.notes;
            nets.push_back( o );
        }

        j["pours"] = nets;
    }
    j["grid"] = { { "pitch", R.gridPitch }, { "w", R.gridW }, { "h", R.gridH }, { "layers", R.gridLayers } };
    j["nets"] = R.nets;
    J conns = J::array();

    for( const ConnReport& c : R.connections )
    {
        auto end = []( const ConnEnd& e )
        {
            J o = { { "x", e.x }, { "y", e.y } };

            if( e.pad )
                o["pad"] = *e.pad;

            return o;
        };

        J o = { { "net", c.net }, { "from", end( c.from ) }, { "to", end( c.to ) }, { "routed", c.routed }, { "length", c.length },
                { "vias", c.vias }, { "bends", c.bends }, { "layers", c.layers }, { "detourRatio", c.detourRatio } };
        put( o, "reason", c.reason );
        put( o, "detail", c.detail );

        if( c.hasBlockedBy )
        {
            o["blockedBy"] = { { "nets", c.blockedNets } };

            if( !c.blockedItems.empty() )
                o["blockedBy"]["items"] = c.blockedItems;
        }

        conns.push_back( o );
    }

    j["connections"] = conns;

    if( R.pairs )
    {
        J arr = J::array();

        for( const PairReport& p : *R.pairs )
        {
            J o = { { "p", p.p }, { "n", p.n }, { "coupled", p.coupled } };
            put( o, "layer", p.layer );
            put( o, "width", p.width );
            put( o, "gap", p.gap );
            put( o, "lengthP", p.lengthP );
            put( o, "lengthN", p.lengthN );
            put( o, "skew", p.skew );
            put( o, "reason", p.reason );
            put( o, "uncoupled", p.uncoupled );
            put( o, "vias", p.vias );
            arr.push_back( o );
        }

        j["pairs"] = arr;
    }

    if( R.impedance )
    {
        J arr = J::array();

        for( const ImpedanceReport& z : *R.impedance )
        {
            J o = { { "nets", z.nets }, { "target", z.target }, { "differential", z.differential }, { "layer", z.layer }, { "model", z.model },
                    { "width", z.width ? J( *z.width ) : J() }, { "applied", z.applied } };
            put( o, "gap", z.gap );
            put( o, "achieved", z.achieved );
            put( o, "note", z.note );
            arr.push_back( o );
        }

        j["impedance"] = arr;
    }

    if( R.matched )
    {
        J arr = J::array();

        for( const MatchReport& m : *R.matched )
        {
            J members = J::array();

            for( const MatchMember& mm : m.members )
            {
                J o = { { "nets", mm.nets }, { "before", mm.before }, { "length", mm.length }, { "matched", mm.matched } };
                put( o, "note", mm.note );
                members.push_back( o );
            }

            arr.push_back( { { "group", m.group }, { "target", m.target }, { "tolerance", m.tolerance }, { "members", members } } );
        }

        j["matched"] = arr;
    }

    if( R.domains )
    {
        J kinds = J::object();

        for( auto& [n, k] : R.domains->kinds )
            kinds[n] = k;

        j["domains"] = { { "kinds", kinds }, { "quiet", R.domains->quiet }, { "noisy", R.domains->noisy }, { "relaxed", R.domains->relaxed } };
    }

    if( R.fences )
    {
        J arr = J::array();

        for( const FenceReport& f : *R.fences )
        {
            J o = { { "net", f.net }, { "ground", f.ground }, { "fence", f.fence }, { "returns", f.returns }, { "spacing", f.spacing } };
            put( o, "note", f.note );
            arr.push_back( o );
        }

        j["fences"] = arr;
    }

    if( R.groups )
    {
        J members = J::object();

        for( auto& [g, refs] : R.groups->members )
            members[g] = refs;

        j["groups"] = { { "clusters", R.groups->clusters }, { "inside", R.groups->inside }, { "insideRouted", R.groups->insideRouted },
                        { "insideVias", R.groups->insideVias }, { "critical", R.groups->critical }, { "members", members } };
    }

    if( R.fanout )
    {
        const FanReport& f = *R.fanout;
        J                o = J::object();

        if( !f.noteOnly )
        {
            J boxed = J::array();

            for( const Boxed& b : f.boxed )
                boxed.push_back( { { "pad", b.pad }, { "net", b.net }, { "reason", b.reason }, { "blockedBy", b.blockedBy } } );

            o = { { "escapes", f.escapes }, { "ring", f.ring }, { "via", f.via }, { "used", f.used }, { "boxed", boxed } };
            put( o, "rows", f.rows );
        }

        put( o, "kept", f.kept );

        if( f.open )
            o["open"] = J::array( { ( *f.open )[0], ( *f.open )[1] } );

        j["fanout"] = o;
    }

    if( !R.plan.is_null() )
        j["plan"] = R.plan;

    if( R.ladder )
    {
        const LadderReport& l = *R.ladder;
        j["ladder"] = { { "rescued", l.rescued }, { "mincut", l.mincut }, { "permuted", l.permuted }, { "orders", l.orders },
                        { "feedback", l.feedback },
                        { "rungs", { { "via", l.rungs[0] }, { "half", l.rungs[1] }, { "neck", l.rungs[2] }, { "escape", l.rungs[3] } } },
                        { "tried", l.tried }, { "rolledBack", l.rolledBack } };
    }

    if( !R.view.is_null() )
        j["view"] = R.view;

    if( !R.planner.is_null() )
        j["planner"] = R.planner;

    return j;
}

namespace
{

J shapeJson( const ShapeP& sp )
{
    if( !sp )
        return nullptr;

    const Shape& s = *sp;
    auto pts = [&]( const std::vector<Pt>& v )
    {
        J a = J::array();

        for( const Pt& q : v )
            a.push_back( { q[0], q[1] } );

        return a;
    };

    switch( s.t )
    {
    case Shape::CIRCLE: return { { "t", "circle" }, { "x", s.x }, { "y", s.y }, { "r", s.r } };
    case Shape::SEG: return { { "t", "seg" }, { "a", { s.a[0], s.a[1] } }, { "b", { s.b[0], s.b[1] } }, { "r", s.r } };
    case Shape::PATH: return { { "t", "path" }, { "pts", pts( s.pts ) }, { "r", s.r } };
    case Shape::RECT:
        return { { "t", "rect" }, { "x", s.x }, { "y", s.y }, { "w", s.w }, { "h", s.h }, { "rot", s.rot }, { "rr", s.rr } };
    case Shape::POLY: return { { "t", "poly" }, { "pts", pts( s.pts ) }, { "solid", s.solid } };
    default: return nullptr;
    }
}

} // namespace


J ModelToJson( const MDoc& D )
{
    J j = J::object();
    j["copper"] = D.copper;
    J lt = J::object();

    for( const auto& [k, v] : D.layerType )
        lt[k] = v;

    j["layerType"] = lt;
    j["outline"] = J::array();

    for( const Pt& p : D.outline )
        j["outline"].push_back( { p[0], p[1] } );

    j["edgeShapes"] = J::array();

    for( const ShapeP& e : D.edgeShapes )
        j["edgeShapes"].push_back( shapeJson( e ) );

    j["copperText"] = J::array();

    for( const MText& t : D.copperText )
        j["copperText"].push_back( { { "layer", t.layer }, { "box", t.box } } );

    j["copperShapes"] = J::array();

    for( const MCopperShape& g : D.copperShapes )
        j["copperShapes"].push_back( { { "layer", g.layer }, { "net", g.net }, { "polys", g.polys } } );

    j["keepouts"] = J::array();

    for( const MKeepoutShape& k : D.keepoutShapes )
    {
        J pts = J::array();

        for( const Pt& p : k.pts )
            pts.push_back( { p[0], p[1] } );

        j["keepouts"].push_back( { { "pts", pts }, { "layers", k.layers } } );
    }

    const MSettings& S = D.settings;
    j["settings"] = { { "clearance", S.clearance }, { "trackWidth", S.trackWidth }, { "viaDiameter", S.viaDiameter },
                      { "viaDrill", S.viaDrill }, { "edgeClearance", S.edgeClearance }, { "holeClearance", S.holeClearance },
                      { "minClearance", S.minClearance }, { "minTrackWidth", S.minTrackWidth },
                      { "minViaDiameter", S.minViaDiameter }, { "minThroughDrill", S.minThroughDrill },
                      { "minViaAnnular", S.minViaAnnular }, { "minResolvedSpokes", S.minResolvedSpokes }, { "minHoleToHole", S.minHoleToHole } };
    J items = J::array();

    for( const MItem& it : D.items )
    {
        if( it.kind == MItem::FOOTPRINT )
        {
            J pads = J::array();

            for( const MPad& p : it.pads )
                pads.push_back( { { "x", p.x }, { "y", p.y }, { "rot", p.rot }, { "w", p.w }, { "h", p.h }, { "net", p.net },
                                  { "number", p.number }, { "type", p.type }, { "shape", p.shape }, { "drill", p.drill },
                                  { "copper", shapeJson( p.copper ) },
                                  { "thermal", { p.zoneConnect, p.thermalAngle, p.thermalGap, p.circle, p.thermalSpokeWidth } } } );

            items.push_back( { { "kind", "footprint" }, { "ref", it.ref }, { "pads", pads } } );
        }
        else if( it.kind == MItem::ZONE )
        {
            const MZone& z = it.zone;
            items.push_back( { { "kind", "zone" }, { "net", z.net }, { "layers", z.layers }, { "keepout", z.keepout },
                               { "polys", z.polygons.size() }, { "noTracks", z.noTracks }, { "noVias", z.noVias },
                               { "noPour", z.noPour }, { "clr", z.connectClearance }, { "minW", z.minThickness }, { "teardrop", z.teardrop },
                               { "thermal", { z.thermalGap, z.padConnection, z.thermalSpokeWidth } } } );
        }
        else
        {
            items.push_back( { { "kind", it.kind == MItem::VIA ? "via" : it.kind == MItem::ARC ? "arc" : "segment" } } );
        }
    }

    j["items"] = items;
    const MNetlist& nl = D.netlist;
    std::unordered_map<const MCond*, int> condIx;
    J conds = J::array();

    for( size_t i = 0; i < nl.conductors.size(); i++ )
    {
        const MCond& c = nl.conductors[i];
        condIx[&c] = (int) i;
        static const char* kinds[] = { "pad", "segment", "arc", "via", "zone" };
        J anchors = J::array();

        for( const Pt& p : c.anchors )
            anchors.push_back( { p[0], p[1] } );

        conds.push_back( { { "kind", kinds[c.kind] }, { "net", c.net }, { "layers", c.layers }, { "shape", shapeJson( c.shape ) },
                           { "anchors", anchors }, { "bbox", { c.bbox[0], c.bbox[1], c.bbox[2], c.bbox[3] } } } );
    }

    j["conductors"] = conds;
    J nets = J::array();

    for( const auto& [key, n] : nl.nets )
    {
        J cls = J::array();

        for( const MCluster* cl : n.clusters )
        {
            J ix = J::array();

            for( const MCond* c : cl->items )
                ix.push_back( condIx[c] );

            cls.push_back( ix );
        }

        const MNetclass nc = S.netclassOf( key );
        nets.push_back( { { "key", key }, { "clusters", cls },
                          { "class", { { "clearance", nc.clearance }, { "track_width", nc.track_width },
                                       { "via_diameter", nc.via_diameter }, { "via_drill", nc.via_drill },
                                       { "isDefault", nc.isDefault } } } } );
    }

    j["nets"] = nets;
    J st = J::array();

    for( const auto& l : D.stackup.layers )
        st.push_back( { { "name", l.name }, { "copper", l.copper }, { "thickness", l.thickness }, { "er", l.er } } );

    j["stackup"] = st;
    return j;
}


// What each option may be: b a boolean, n a number, s a string, a a list, o an object.  An option that is not here, or
// is of another type, is refused by name before anything runs: read quietly as "not given", a misspelt option gives a
// run that looks right and is not what was asked for.
namespace
{
struct KEY
{
    const char* name;
    const char* types;
};

const KEY TOP[] = {
    { "edgeRuns", "b" }, { "fence", "bo" }, { "separate", "bo" }, { "nets", "a" }, { "layers", "a" }, { "allowVias", "b" },
    { "ripUp", "b" }, { "ripup", "s" }, { "passes", "n" }, { "pitch", "n" }, { "weights", "o" }, { "signalWidth", "n" },
    { "powerWidth", "n" }, { "impedance", "b" }, { "splitPairs", "b" }, { "fanoutVias", "b" }, { "plan", "bo" },
    { "escapes", "bno" }, { "escapeRows", "a" }, { "fanoutLanes", "bn" }, { "matchLengths", "b" }, { "match", "a" },
    { "skewTolerance", "n" }, { "maxAmplitude", "n" }, { "pairs", "b" }, { "pairGap", "n" }, { "pairEscape", "b" },
    { "maxUncoupled", "n" }, { "fewerVias", "b" }, { "maxViasPerConnection", "n" }, { "antennaBand", "n" }, { "smallVias", "b" },
    { "bundle", "b" }, { "planarFirst", "b" }, { "timeMs", "n" }, { "zones", "b" }, { "joinOwn", "b" }, { "groups", "o" },
    { "groupsFirst", "b" }, { "criticalFirst", "b" }, { "splitPlaneEnds", "b" }, { "planeShortcuts", "b" }, { "planeDrops", "b" },
    { "planeCost", "n" }, { "planes", "b" }, { "order", "a" }, { "netOpts", "o" }, { "keepouts", "a" }, { "explain", "b" },
    { "stitch", "b" }, { "connRips", "n" }, { "blockerRips", "n" }, { "view", "o" }, { "precheck", "b" }, { "earlyStop", "b" }, { "retryOpen", "b" },
    { "pours", "bo" },
};
const KEY POURS[] = { { "nets", "a" }, { "currents", "o" }, { "tempRise", "n" }, { "minCurrent", "n" }, { "ground", "b" },
                      { "stitchSpacing", "n" }, { "stitch", "b" } };
const KEY FENCE[] = { { "spacing", "n" }, { "nets", "a" }, { "returnVias", "b" } };
const KEY SEPARATE[] = { { "quiet", "n" }, { "noisy", "n" }, { "nearPads", "n" } };
const KEY WEIGHTS[] = { { "length", "n" }, { "via", "n" }, { "bend45", "n" }, { "bend90", "n" }, { "wrongDir", "n" },
                        { "viaLevel", "n" }, { "extraLevels", "n" }, { "mitre", "n" } };
const KEY PLAN[] = { { "tile", "n" }, { "iters", "n" }, { "layerCost", "n" }, { "outside", "n" }, { "open", "n" }, { "ring", "n" },
                     { "mask", "b" }, { "vias", "b" }, { "strict", "b" }, { "order", "b" }, { "rip", "b" }, { "steer", "s" },
                     { "paths", "o" } };
const KEY ESCAPES[] = { { "depth", "n" }, { "spread", "n" }, { "small", "b" } };
const KEY NETOPT[] = { { "layers", "a" }, { "width", "n" }, { "impedance", "n" }, { "priority", "n" }, { "maxVias", "n" },
                       { "allowVias", "b" }, { "kind", "s" }, { "avoid", "a" }, { "viaAvoid", "a" } };
const KEY VIEW[] = { { "ref", "s" }, { "box", "a" }, { "depths", "a" }, { "margin", "n" } };

char typeOf( const OJ& v )
{
    return v.is_boolean() ? 'b' : v.is_number() ? 'n' : v.is_string() ? 's' : v.is_array() ? 'a' : v.is_object() ? 'o' : '0';
}

std::string wanted( const char* types )
{
    std::string out;

    for( const char* t = types; *t; t++ )
    {
        out += out.empty() ? "" : " or ";
        out += *t == 'b' ? "true or false" : *t == 'n' ? "a number" : *t == 's' ? "text" : *t == 'a' ? "a list" : "an object";
    }

    return out;
}

template <size_t N>
void check( const OJ& j, const KEY ( &keys )[N], const std::string& where, J& problems )
{
    for( auto it = j.begin(); it != j.end(); ++it )
    {
        const KEY* k = nullptr;

        for( const KEY& c : keys )
        {
            if( it.key() == c.name )
                k = &c;
        }

        const std::string field = where + it.key();

        if( !k )
        {
            // the nearest known name, for the common slip of a letter or of the case
            std::string near_;
            auto        lower = []( std::string v ) { for( char& c : v ) c = (char) std::tolower( (unsigned char) c ); return v; };
            std::string want = lower( it.key() );
            want.erase( std::remove( want.begin(), want.end(), '_' ), want.end() );

            for( const KEY& c : keys )
            {
                if( lower( c.name ) == want )
                    near_ = c.name;
            }

            problems.push_back( { { "field", field },
                                  { "message", "there is no option \"" + field + "\"" + ( near_.empty() ? "" : "; did you mean \"" + where + near_ + "\"?" ) } } );
            continue;
        }

        // undefined in the web's options arrives as null: the same as not given
        if( it.value().is_null() )
            continue;

        if( !strchr( k->types, typeOf( it.value() ) ) )
            problems.push_back( { { "field", field }, { "message", "\"" + field + "\" must be " + wanted( k->types ) } } );
    }
}
} // namespace

J ValidateOptions( const OJ& j )
{
    J problems = J::array();

    if( j.is_null() )
        return problems;

    if( !j.is_object() )
    {
        problems.push_back( { { "field", "options" }, { "message", "the options must be an object" } } );
        return problems;
    }

    check( j, TOP, "", problems );

    auto sub = [&]( const char* key, auto& keys )
    {
        auto it = j.find( key );

        if( it != j.end() && it->is_object() )
            check( *it, keys, std::string( key ) + ".", problems );
    };

    sub( "fence", FENCE );
    sub( "separate", SEPARATE );
    sub( "weights", WEIGHTS );
    sub( "plan", PLAN );
    sub( "escapes", ESCAPES );
    sub( "view", VIEW );
    sub( "pours", POURS );

    if( auto it = j.find( "pours" ); it != j.end() && it->is_object() )
    {
        if( auto c = it->find( "currents" ); c != it->end() && c->is_object() )
        {
            for( auto n = c->begin(); n != c->end(); ++n )
            {
                if( !n.value().is_number() || !( n.value().get<double>() >= 0 ) )
                    problems.push_back( { { "field", "pours.currents." + n.key() }, { "message", "\"pours.currents." + n.key() + "\" must be 0 or more (amps)" } } );
            }
        }
    }

    if( auto it = j.find( "netOpts" ); it != j.end() && it->is_object() )
    {
        for( auto n = it->begin(); n != it->end(); ++n )
        {
            if( n.value().is_object() )
                check( n.value(), NETOPT, "netOpts." + n.key() + ".", problems );
            else if( !n.value().is_null() )
                problems.push_back( { { "field", "netOpts." + n.key() }, { "message", "\"netOpts." + n.key() + "\" must be an object" } } );
        }
    }

    auto positive = [&]( const char* key, double least, const char* what )
    {
        auto it = j.find( key );

        if( it != j.end() && it->is_number() && !( it->get<double>() >= least ) )
            problems.push_back( { { "field", key }, { "message", std::string( "\"" ) + key + "\" must be " + what } } );
    };

    positive( "passes", 1, "1 or more" );
    positive( "timeMs", 0, "0 or more (milliseconds)" );
    positive( "pitch", 0, "0 or more (mm)" );
    positive( "maxViasPerConnection", 0, "0 or more" );

    if( auto it = j.find( "ripup" ); it != j.end() && it->is_string() )
    {
        const std::string v = it->get<std::string>();

        if( v != "near" && v != "mincut" && v != "ladder" )
            problems.push_back( { { "field", "ripup" }, { "message", "\"ripup\" must be near, mincut or ladder" } } );
    }

    return problems;
}

J AutorouteJson( const BOARD* aBoard, const J& aRequest )
{
    const OJ opts = OJ::parse( aRequest.contains( "options" ) ? aRequest["options"].dump() : std::string( "{}" ) );

    // refused before the board is read and before any job starts, each bad field by name
    if( !aRequest.value( "lenient", false ) )
    {
        const J problems = ValidateOptions( opts );

        if( !problems.empty() )
        {
            return { { "error", problems[0]["message"] }, { "code", "INVALID_PARAM" }, { "field", problems[0]["field"] }, { "problems", problems } };
        }
    }

    if( aRequest.value( "validate", false ) )
        return { { "ok", true } };

    std::unique_ptr<MDoc> doc = ReadModel( aBoard );

    if( aRequest.value( "dump", std::string() ) == "model" )
        return ModelToJson( *doc );

    // The run as a job (analysis_job.h): the host hears where it is, its log and, when it asks, the state after each
    // pass; and may stop it (the best state so far is the answer) or cancel it.
    JOB_TALK   talk( "autoroute" );
    const bool iterations = aRequest.value( "iterations", false );
    int        runNo = 0;

    auto progress = [&]( const Progress& p )
    {
        talk.Progress( { { "stage", "pass" }, { "run", runNo }, { "pass", p.pass }, { "done", p.done }, { "total", p.total }, { "routed", p.routed },
                         { "net", p.net }, { "progress", p.total ? std::min( 1.0, (double) p.done / p.total ) : 0.0 } } );
    };

    auto onRouter = [&]( Router* r )
    {
        if( !r )
            return;

        runNo++;

        for( const std::string& line : r->logLines )
            talk.Log( line );

        r->onLog = [&talk]( const std::string& line ) { talk.Log( line ); };
        r->onPoll = [&talk]() { return talk.Stop(); };

        if( iterations && talk.Listening() )
        {
            r->onPass = [&talk, r, &runNo]( int pass, bool best )
            {
                RouteResult now = r->result();
                J           ev = { { "type", "iteration" }, { "run", runNo }, { "pass", pass }, { "best", best }, { "routed", now.routed }, { "total", now.total } };
                ev["items"] = ResultToJson( now )["items"];
                talk.Send( ev );
            };
        }
    };

    RouteOptions ropts = OptionsFromJson( opts );

    // the currents size a supply's tracks whether or not pours are asked for (Router::ownWidth)
    AddConstraintCurrents( aBoard, ropts.pours );

    RouteResult r = Route( *doc, ropts, progress, onRouter );

    if( talk.control == JOB_CANCEL )
        return { { "cancelled", true }, { "total", r.total }, { "log", r.log } };

    return ResultToJson( r );
}

} // namespace AR
} // namespace ANALYSIS

namespace ANALYSIS
{
namespace AR
{

J RoutePlanJson( const BOARD* aBoard, const J& aRequest )
{
    std::unique_ptr<MDoc> doc = ReadModel( aBoard );
    return RoutePlanOnModel( *doc, aRequest );
}


J RoutePlanOnModel( const MDoc& aDoc, const J& aRequest )
{
    // The router's own reading of the board (classes, clearances, keep-outs, pads) with only the planner asked for.
    OJ o = OJ::object();

    if( aRequest.contains( "nets" ) && aRequest["nets"].is_array() )
        o["nets"] = OJ::parse( aRequest["nets"].dump() );

    if( aRequest.contains( "layers" ) && aRequest["layers"].is_array() )
        o["layers"] = OJ::parse( aRequest["layers"].dump() );

    RouteOptions ropts = OptionsFromJson( o );
    ropts.planner.on = true;

    if( aRequest.contains( "ref" ) && aRequest["ref"].is_string() )
        ropts.planner.ref = aRequest["ref"].get<std::string>();

    if( aRequest.contains( "box" ) )
    {
        Box bx{};

        if( box( OJ::parse( aRequest["box"].dump() ), bx ) )
            ropts.planner.box = bx;
        else
            return { { "error", "box is [x0, y0, x1, y1] in mm" }, { "code", "INVALID_PARAM" }, { "field", "box" } };
    }

    if( aRequest.contains( "time_s" ) && aRequest["time_s"].is_number() )
        ropts.planner.aloneMs = std::clamp( aRequest["time_s"].get<double>(), 0.0, 120.0 ) * 1000;

    if( aRequest.contains( "max_rows" ) && aRequest["max_rows"].is_number() )
        ropts.planner.maxRows = std::clamp( aRequest["max_rows"].get<int>(), 1, 2000 );

    if( aRequest.value( "probes_only", false ) )
        ropts.planner.probesOnly = true;

    if( aRequest.contains( "probes" ) && aRequest["probes"].is_array() )
    {
        int n = 0;

        for( const J& p : aRequest["probes"] )
        {
            n++;
            auto xy = [&]( const char* k, Pt& out )
            {
                if( !p.contains( k ) || !p[k].is_array() || p[k].size() < 2 || !p[k][0].is_number() || !p[k][1].is_number() )
                    return false;

                out = { p[k][0].get<double>(), p[k][1].get<double>() };
                return true;
            };

            PlannerProbe q;

            if( !p.is_object() || !xy( "from", q.a ) || !xy( "to", q.b ) )
            {
                return { { "error", "probe " + std::to_string( n ) + " needs from: [x, y] and to: [x, y] in mm" },
                         { "code", "INVALID_PARAM" }, { "field", "probes" } };
            }

            q.layer = p.value( "layer", std::string() );
            q.net = p.value( "net", std::string() );
            ropts.planner.probes.push_back( q );

            if( ropts.planner.probes.size() >= 40 )
                break;
        }
    }

    RouteResult r = Route( aDoc, ropts, nullptr, nullptr );

    if( r.planner.is_null() )
        return { { "error", "The board has nothing to plan: no copper layer to route on." } };

    return r.planner;
}

} // namespace AR
} // namespace ANALYSIS
